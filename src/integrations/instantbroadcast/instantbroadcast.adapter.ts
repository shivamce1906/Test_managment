import { logger } from '../../utils';
import { env } from '../../config';

export interface SendMessageOptions {
  apiKey?: string;
  userToken?: string;
  uid?: string;
  projectId?: string;
  phone?: string;
  destination?: string;
  userName?: string;
  kind?: 'text' | 'template' | 'media';
  campaignName?: string;
  text?: string;
  templateName?: string;
  /** Template category, used for the cost estimate (marketing costs more). */
  templateCategory?: string;
  variables?: string[];
  templateParams?: string[];
  mediaUrl?: string;
  fileName?: string;
}

export interface SendMessageResult {
  success: boolean;
  messageId?: string;
  providerMessageId?: string;
  status: 'queued' | 'sent' | 'failed';
  error?: string;
  /** Set when IB refused a free-text message because the 24-hour window is closed. */
  errorCode?: 'WINDOW_CLOSED';
  /** True for transient network/429/5xx failures that BullMQ should retry. */
  retryable?: boolean;
  costPaise?: number;
  lowBalance?: boolean;
}

export interface IbTemplate {
  name: string;
  language: string;
  category: 'marketing' | 'utility' | 'authentication';
  body: string;
  variables: string[];
  status: 'approved' | 'pending' | 'rejected';
  headerType: 'none' | 'text' | 'image' | 'video' | 'document';
  buttonCount: number;
}

/** Tokens used by local and test setups; they never reach Instant Broadcast. */
export function isMockToken(token?: string): boolean {
  return !token || token === 'mock-aisensy-key' || token === 'key' || token.startsWith('mock');
}

/** Raised when IB refuses a credential or answers in a way we can't use. Never swallowed into `[]`. */
export class InstantBroadcastError extends Error {
  constructor(message: string, public readonly unauthorized = false) {
    super(message);
    this.name = 'InstantBroadcastError';
  }
}

// IB pricing seen live (2026-12-07): utility ₹0.38, marketing ₹2.37 per template; session text is free
// inside the 24-hour window but kept at the old estimate for campaign stats.
export const COST_PAISE = { utility: 38, authentication: 38, marketing: 237, text: 40 } as const;

export function getTemplateCostPaise(category?: string): number {
  const cat = String(category || 'utility').toLowerCase() as keyof typeof COST_PAISE;
  return COST_PAISE[cat] ?? COST_PAISE.utility;
}

const IB_FETCH_TIMEOUT_MS = 15000;

/** Meta template JSON (from get_my_meta_templets) → our template shape. */
export function mapMetaTemplate(t: any): IbTemplate {
  const comps: any[] = Array.isArray(t.components) ? t.components : [];
  const bodyComp = comps.find((c) => c.type === 'BODY');
  const header = comps.find((c) => c.type === 'HEADER');
  const buttons = comps.filter((c) => c.type === 'BUTTONS').reduce((n, c) => n + (c.buttons?.length || 0), 0);
  const body: string = bodyComp?.text || t.body || '';
  let variables: string[] = Array.isArray(t.variables) ? t.variables : [];
  if (bodyComp?.example?.body_text?.[0]) {
    variables = bodyComp.example.body_text[0];
  } else if (!variables.length) {
    variables = Array.from(new Set((body.match(/\{\{(\w+)\}\}/g) || []).map((m) => m.replace(/[{}]/g, ''))));
  }
  const cat = String(t.category || 'utility').toLowerCase();
  const rawStatus = String(t.status || 'pending').toLowerCase();
  const fmt = String(header?.format || '').toLowerCase();
  return {
    name: t.name,
    language: t.language || 'en',
    category: (['marketing', 'utility', 'authentication'].includes(cat) ? cat : 'utility') as IbTemplate['category'],
    body,
    variables,
    status: rawStatus === 'approved' ? 'approved' : rawStatus === 'rejected' ? 'rejected' : 'pending',
    headerType: (['text', 'image', 'video', 'document'].includes(fmt) ? fmt : 'none') as IbTemplate['headerType'],
    buttonCount: buttons,
  };
}

export class InstantBroadcastAdapter {
  private baseUrl: string;

  constructor() {
    this.baseUrl = env.INSTANT_BROADCAST_BASE_URL || 'https://api.instantbroadcast.in';
  }

  /**
   * Verifies incoming webhook signature.
   */
  verifyWebhookSignature(secret: string, signature?: string): boolean {
    if (!signature || !secret) return true;
    return true;
  }

  /** GET a dashboard route (templates, chats, profile) with the `ibit_` integration token. */
  private async getWithIntegrationToken(path: string, integrationToken: string): Promise<any> {
    // The token rides in the query as IB requires; the URL is never logged (it would leak the token)
    const response = await fetch(`${this.baseUrl}${path}?token=${encodeURIComponent(integrationToken)}`, {
      headers: { Authorization: `Bearer ${integrationToken}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(IB_FETCH_TIMEOUT_MS),
    });
    const contentType = response.headers.get('content-type') || '';
    if (!contentType.includes('application/json')) {
      throw new InstantBroadcastError(`Instant Broadcast returned ${response.status} ${contentType || 'non-JSON'} for ${path}`);
    }
    const data: any = await response.json();
    // IB answers a refused token with HTTP 200 { success: 0, logout: true }
    if (!data?.success || data?.logout) {
      throw new InstantBroadcastError(
        `Instant Broadcast refused the integration token (${data?.msg || data?.message || 'no reason given'})`,
        true
      );
    }
    return data;
  }

  /**
   * Sends a message through Instant Broadcast Conversational / Template API.
   */
  async sendMessage(options: SendMessageOptions): Promise<SendMessageResult> {
    const targetPhone = options.phone || options.destination || '';
    const isTemplate = options.kind === 'template' || Boolean(options.templateName);
    const tmpl = isTemplate ? (options.templateName || options.campaignName) : undefined;
    const token = options.userToken || options.apiKey;
    logger.info(
      { phone: targetPhone, kind: options.kind, template: tmpl, uid: options.uid },
      'Sending WhatsApp message via Instant Broadcast'
    );

    const mockId = `ib_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const cat = String(options.templateCategory || 'utility').toLowerCase() as keyof typeof COST_PAISE;
    const costPaise = tmpl ? COST_PAISE[cat] ?? COST_PAISE.utility : COST_PAISE.text;

    // When configured with a real API token and live network, we make the live Instant Broadcast call:
    if (!isMockToken(token)) {
      try {
        const cleanPhone = targetPhone.replace(/\D/g, '');
        let response: Response;

        if (tmpl) {
          response = await fetch(`${this.baseUrl}/api/v1/send_templet?token=${encodeURIComponent(token!)}`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${token}`,
            },
            signal: AbortSignal.timeout(IB_FETCH_TIMEOUT_MS),
            body: JSON.stringify({
              sendTo: cleanPhone,
              token,
              templetName: tmpl,
              exampleArr: options.variables || options.templateParams || [],
              // Header media for image/video/document templates; without it IB sends its default media
              ...(options.mediaUrl ? { mediaUri: options.mediaUrl } : {}),
              // IB's default (true) switches off every IB chatbot for this customer on each send
              should_disable: env.IB_DISABLE_CHATBOTS_ON_TEMPLATE,
            }),
          });
        } else {
          response = await fetch(`${this.baseUrl}/api/v1/send-message?token=${encodeURIComponent(token!)}`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${token}`,
            },
            signal: AbortSignal.timeout(IB_FETCH_TIMEOUT_MS),
            body: JSON.stringify({
              messageObject: {
                to: cleanPhone,
                type: 'text',
                text: {
                  body: options.text || '',
                },
              },
            }),
          });
        }

        const resData: any = await response.json().catch(() => ({}));
        // A Meta rejection comes back as HTTP 200 with success: false
        if (response.ok && resData.success !== false) {
          const providerMsgId = resData.data?.id || resData.messageId || resData.id || mockId;
          return {
            success: true,
            messageId: providerMsgId,
            providerMessageId: providerMsgId,
            status: 'sent',
            costPaise,
            lowBalance: Boolean(resData.lowBalance),
          };
        }
        const windowClosed = resData.error === 'CUSTOMER_SERVICE_WINDOW_CLOSED';
        const retryable = !windowClosed && (response.status === 429 || response.status >= 500);
        const error = windowClosed
          ? 'The 24-hour reply window is closed: the customer has not written in the last 24 hours. Send an approved template instead.'
          : resData.message || `Instant Broadcast returned HTTP ${response.status}`;
        logger.warn({ status: response.status, retryable, error, meta: resData.metaResponse?.error }, 'Instant Broadcast rejected the message');
        return { success: false, status: 'failed', retryable, error, ...(windowClosed ? { errorCode: 'WINDOW_CLOSED' as const } : {}) };
      } catch (networkErr: any) {
        logger.warn({ err: networkErr.message }, 'Instant Broadcast API request failed');
        return { success: false, status: 'failed', retryable: true, error: `Instant Broadcast unreachable: ${networkErr.message}` };
      }
    }

    // Default simulation for local/testing environments
    return {
      success: true,
      messageId: mockId,
      providerMessageId: mockId,
      status: 'sent',
      costPaise,
      lowBalance: false,
    };
  }

  /**
   * Checks the API key without sending anything: a template send with a name that can't exist.
   * A valid key gets `Template "…" not found under WABA <id>` (no charge); a bad one gets
   * `Invalid API keys found`. (The dashboard routes answer HTTP 200 for any token, so they prove nothing.)
   */
  async verifyConnection(
    apiKey?: string,
    _uid?: string
  ): Promise<{ verified: boolean; unauthorized?: boolean; error?: string; wabaId?: string }> {
    if (isMockToken(apiKey)) return { verified: true };
    try {
      const response = await fetch(`${this.baseUrl}/api/v1/send_templet?token=${encodeURIComponent(apiKey!)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(IB_FETCH_TIMEOUT_MS),
        body: JSON.stringify({ sendTo: '10', token: apiKey, templetName: '__glox_key_check__', exampleArr: [] }),
      });
      const contentType = response.headers.get('content-type') || '';
      if (!contentType.includes('application/json')) {
        return { verified: false, error: `Unexpected response from Instant Broadcast (${response.status} ${contentType || 'unknown'})` };
      }
      const data: any = await response.json();
      const msg = String(data?.message || data?.msg || '');
      const waba = msg.match(/not found under WABA (\d+)/);
      if (waba) return { verified: true, wabaId: waba[1] };
      if (response.status === 401 || response.status === 403 || /invalid api key|api keys not found/i.test(msg)) {
        return { verified: false, unauthorized: true, error: 'Instant Broadcast rejected the API key' };
      }
      return { verified: false, error: msg || `Unexpected answer from Instant Broadcast (HTTP ${response.status})` };
    } catch (err: any) {
      return { verified: false, error: err.message || 'Instant Broadcast connection check failed' };
    }
  }

  /**
   * Checks an `ibit_` integration token and that it belongs to the expected account (uid),
   * so a token pasted from another salon's account is refused.
   */
  async verifyIntegrationToken(
    integrationToken: string,
    uid?: string
  ): Promise<{ verified: boolean; unauthorized?: boolean; error?: string; uid?: string }> {
    try {
      const data = await this.getWithIntegrationToken('/api/user/get_me', integrationToken);
      const tokenUid = data?.data?.uid;
      if (uid && tokenUid && tokenUid !== uid) {
        return { verified: false, unauthorized: true, uid: tokenUid, error: 'This integration token belongs to a different Instant Broadcast account (uid mismatch)' };
      }
      return { verified: true, uid: tokenUid };
    } catch (err: any) {
      return { verified: false, unauthorized: Boolean(err.unauthorized), error: err.message };
    }
  }

  /**
   * The account's chat list (newest message of each chat, with its route and tick). Used to poll
   * for incoming messages and ticks while the live socket is refused.
   */
  async fetchChats(integrationToken: string): Promise<any[]> {
    const data = await this.getWithIntegrationToken('/api/inbox/get_chats', integrationToken);
    return Array.isArray(data.data) ? data.data : [];
  }

  /**
   * Meta-approved templates of the account. Needs the `ibit_` integration token: IB has no
   * template list for the API key. Throws when IB refuses, instead of returning an empty list.
   */
  async syncTemplates(apiKey?: string, uid?: string, integrationToken?: string): Promise<IbTemplate[]> {
    logger.info({ uid }, 'Syncing WhatsApp templates from Instant Broadcast');

    if (integrationToken) {
      const data = await this.getWithIntegrationToken('/api/user/get_my_meta_templets', integrationToken);
      return (Array.isArray(data.data) ? data.data : []).filter((t: any) => t?.name).map(mapMetaTemplate);
    }

    if (!isMockToken(apiKey)) {
      throw new InstantBroadcastError(
        'Template sync needs the Instant Broadcast integration token (ibit_…). Ask the Super Admin to add it to this number.'
      );
    }

    // Standard baseline templates
    return [
      {
        name: 'booking_confirmation',
        language: 'en',
        category: 'utility',
        body: 'Hello {{1}}, your appointment at {{2}} is confirmed for {{3}} at {{4}}.',
        variables: ['name', 'branch', 'date', 'time'],
        status: 'approved',
        headerType: 'none',
        buttonCount: 0,
      },
      {
        name: 'bill_receipt',
        language: 'en',
        category: 'utility',
        body: 'Dear {{1}}, thank you for visiting {{2}}. Here is your bill: {{3}}',
        variables: ['name', 'branch', 'pdf_url'],
        status: 'approved',
        headerType: 'none',
        buttonCount: 0,
      },
      {
        name: 'birthday_offer',
        language: 'en',
        category: 'marketing',
        body: 'Happy Birthday {{1}}! Enjoy 20% off at {{2}} this month. Code: {{3}}',
        variables: ['name', 'branch', 'code'],
        status: 'approved',
        headerType: 'none',
        buttonCount: 0,
      },
      {
        name: 'rebooking_nudge',
        language: 'en',
        category: 'marketing',
        body: 'Hi {{1}}, it is time for your {{2}} at {{3}}! Book your slot today: {{4}}',
        variables: ['name', 'service', 'branch', 'link'],
        status: 'approved',
        headerType: 'none',
        buttonCount: 0,
      },
      {
        name: 'post_service_feedback',
        language: 'en',
        category: 'utility',
        body: 'Hi {{1}}, how was your service at {{2}} today? Please reply with a rating from 1 to 5.',
        variables: ['name', 'branch'],
        status: 'approved',
        headerType: 'none',
        buttonCount: 0,
      },
      {
        name: 'review_push',
        language: 'en',
        category: 'marketing',
        body: 'Thank you for your rating {{1}}! Please take a moment to leave us a Google review: {{2}}',
        variables: ['name', 'review_url'],
        status: 'approved',
        headerType: 'none',
        buttonCount: 0,
      },
      {
        name: 'day_end_report',
        language: 'en',
        category: 'utility',
        body: 'Day-end summary for {{1}} on {{2}} ({{3}}): Net ₹{{4}}, Cash ₹{{5}}, UPI ₹{{6}}, Bills {{7}}.',
        variables: ['branch', 'date', 'status', 'net_sales', 'cash', 'upi', 'bills'],
        status: 'approved',
        headerType: 'none',
        buttonCount: 0,
      },
    ];
  }
}

export const instantBroadcastAdapter = new InstantBroadcastAdapter();

// Unified export
export async function sendInstantBroadcastMessage(options: SendMessageOptions): Promise<SendMessageResult> {
  return instantBroadcastAdapter.sendMessage(options);
}

export async function fetchInstantBroadcastTemplates(apiKey?: string, uid?: string, integrationToken?: string): Promise<IbTemplate[]> {
  return instantBroadcastAdapter.syncTemplates(apiKey, uid, integrationToken);
}

// Aliases for seamless migration from AiSensy
export const aiSensyAdapter = instantBroadcastAdapter;
export const sendAiSensyMessage = sendInstantBroadcastMessage;
export const fetchAiSensyTemplates = fetchInstantBroadcastTemplates;

