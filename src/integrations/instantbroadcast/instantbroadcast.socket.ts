import { io, Socket } from 'socket.io-client';
import { logger } from '../../utils';
import { env } from '../../config';
import { emitToBranch, emitToOwners } from '../../socket';

export interface InstantBroadcastSocketConfig {
  uid: string;
  userToken: string;
  businessId: string;
  numberId: string;
  /** `ibit_` token: when set, the chat list is polled so chats arrive even if the socket is refused. */
  integrationToken?: string;
}

/** Records the live connection state on the number, for the admin and owner screens. */
async function setLiveStatus(config: InstantBroadcastSocketConfig, liveStatus: 'connected' | 'revoked' | 'polling') {
  try {
    const { WaNumber } = await import('../../models');
    await WaNumber.updateOne(
      { _id: config.numberId, businessId: config.businessId },
      { $set: { 'instantBroadcast.liveStatus': liveStatus, 'instantBroadcast.liveStatusAt': new Date() } }
    ).setOptions({ skipTenantScope: true });
  } catch (err: any) {
    logger.warn({ err: err.message, uid: config.uid }, 'Could not record the WhatsApp live status');
  }
  emitToOwners(config.businessId, 'wa:live_status', { numberId: config.numberId, liveStatus });
}

/**
 * Relays a provider event about one chat to that chat's branch (plus owners).
 * Events we can't tie to a stored conversation go to owners only, never to every branch.
 */
async function emitForChat(config: InstantBroadcastSocketConfig, chatId: string | undefined, event: string, payload: any) {
  if (chatId) {
    const { WaConversation } = await import('../../models');
    const conv = await WaConversation.findOne({ businessId: config.businessId, providerChatId: chatId })
      .select('branchId')
      .setOptions({ skipTenantScope: true });
    if (conv) return emitToBranch(config.businessId, conv.branchId.toString(), event, payload);
  }
  emitToOwners(config.businessId, event, payload);
}

/**
 * IB's `update_chat_list` carries each changed chat with its newest message as a JSON string
 * (verified live 2026-11-03): `route` INCOMING = the customer wrote, OUTGOING = we sent it and
 * `status` is its tick. Incoming messages are stored (duplicates by wamid are skipped); outgoing
 * ones only move the tick of a message we sent.
 */
export async function ingestChatList(config: InstantBroadcastSocketConfig, data: any) {
  const { applyMessageStatus, processInboundWebhook } = await import('../../services/whatsapp.service');
  const chats: any[] = Array.isArray(data) ? data : Array.isArray(data?.chats) ? data.chats : [];
  for (const chat of chats) {
    let last: any = chat?.last_message;
    if (typeof last === 'string') {
      try {
        last = JSON.parse(last);
      } catch {
        continue;
      }
    }
    if (!last?.metaChatId || chat?.is_group) continue;

    if (last.route === 'INCOMING') {
      const mobile = String(chat.sender_mobile || last.senderMobile || '').replace(/\D/g, '');
      if (!mobile) continue;
      // Media comes as { type: 'image', msgContext: { image: { link, caption? } }, text: { body: '' } }
      // (seen live 2026-11-13); the same shape holds for video, audio, document and sticker.
      const type = String(last.type || last.msgContext?.type || 'text');
      const media = type === 'text' ? undefined : last.msgContext?.[type];
      const mediaUrl: string | undefined =
        last.mediaUrl || (typeof media?.link === 'string' && media.link ? media.link : undefined);
      const body: string | undefined =
        last.text?.body || last.msgContext?.text?.body || media?.caption || last.caption || undefined;
      await processInboundWebhook(config.numberId, {
        from: `+${mobile}`,
        // A type we can't show (location, contacts, …) is still stored, so it isn't replayed
        text: body || (!mediaUrl && type !== 'text' ? `[${type}]` : undefined),
        providerMessageId: last.metaChatId,
        mediaUrl,
        mediaType: mediaUrl ? type : undefined,
        senderName: chat.sender_name || last.senderName || undefined,
        providerChatId: chat.chat_id,
        // Unix seconds; the list replays old chats, so this keeps their 24-hour window honest
        sentAt: Number(last.timestamp) > 0 ? new Date(Number(last.timestamp) * 1000) : undefined,
      });
    } else if (last.route === 'OUTGOING' && ['sent', 'delivered', 'read', 'failed'].includes(last.status)) {
      await applyMessageStatus(config.businessId, last.metaChatId, last.status);
    }
  }
}

class InstantBroadcastSocketManager {
  private sockets: Map<string, Socket> = new Map();
  /** Chat-list pollers by uid, and the last message + tick seen per chat (so only changes are ingested). */
  private pollers: Map<string, NodeJS.Timeout> = new Map();
  private seen: Map<string, Map<string, string>> = new Map();
  /** What each open socket was built for: its handlers route events with this config. */
  private configs: Map<string, InstantBroadcastSocketConfig> = new Map();
  private wsUrl: string;

  constructor() {
    this.wsUrl = env.INSTANT_BROADCAST_WS_URL || 'https://api.instantbroadcast.in';
  }

  /**
   * Connect or reconnect a socket connection for a specific WhatsApp account / UID.
   */
  public connectAccount(config: InstantBroadcastSocketConfig): Socket {
    const existing = this.sockets.get(config.uid);
    const previous = this.configs.get(config.uid);
    // Reuse a live socket only if it was built for the same business, number and key. The event
    // handlers capture the config, so an account moved to another business (or given a new key)
    // must get a fresh socket, or its messages keep landing in the old business.
    const sameConfig =
      previous?.businessId === config.businessId &&
      previous?.numberId === config.numberId &&
      previous?.userToken === config.userToken &&
      previous?.integrationToken === config.integrationToken;
    if (existing && existing.connected && sameConfig) {
      return existing;
    }
    this.startPolling(config);

    if (existing) {
      existing.removeAllListeners();
      existing.disconnect();
    }
    this.configs.set(config.uid, config);

    logger.info({ uid: config.uid, wsUrl: this.wsUrl }, 'Connecting to Instant Broadcast WebSocket engine');

    const socket = io(this.wsUrl, {
      auth: {
        uid: config.uid,
        userToken: config.userToken,
        token: config.userToken,
        agent: 'false',
      },
      query: {
        uid: config.uid,
        userToken: config.userToken,
        token: config.userToken,
        agent: 'false',
      },
      // IB refuses a direct WebSocket (HTTP 400); it accepts polling first, then upgrades
      transports: ['polling', 'websocket'],
      reconnection: true,
      reconnectionAttempts: Infinity,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 5000,
    });

    // Live debugging: IB_LOG_RAW=true logs every provider event as received
    if (process.env.IB_LOG_RAW === 'true') {
      socket.onAny((event: string, ...args: any[]) => logger.info({ uid: config.uid, event, args }, 'Instant Broadcast raw event'));
    }

    // 1. Handshake Confirmation
    socket.on('connection_ack', (info: any) => {
      logger.info(
        { uid: config.uid, socketId: socket.id, serverId: info?.id, info },
        'Connected to Instant Broadcast WebSocket engine'
      );
      void setLiveStatus(config, 'connected');
    });

    // IB signs the session out (seen live 2026-12-07: { reason: 'session_revoked' } right after
    // connecting with the API key). Reconnecting just repeats it, so stop and rely on polling.
    socket.on('force_logout', (info: any) => {
      logger.error(
        { uid: config.uid, reason: info?.reason, polling: this.pollers.has(config.uid) },
        'Instant Broadcast signed the live socket out; not reconnecting'
      );
      socket.io.reconnection(false);
      socket.disconnect();
      void setLiveStatus(config, this.pollers.has(config.uid) ? 'polling' : 'revoked');
    });

    // 2. Real-Time Chat Stream (Server -> Client)
    socket.on('update_conversation', async (data: any) => {
      logger.info({ uid: config.uid, chatId: data?.chatId }, 'Instant Broadcast: update_conversation received');
      try {
        const { processInboundWebhook } = await import('../../services/whatsapp.service');
        const chatId = data?.chatId;
        const conv = data?.conversation;
        const lastMsg = conv?.lastMessage || {};
        const route = lastMsg.route || data?.route;
        if (route === 'OUTGOING') {
          await emitForChat(config, chatId, 'wa:conversation_update', { chatId, data, numberId: config.numberId });
          return;
        }

        const fromPhone = lastMsg.sender || conv?.phone || data?.phone || '';
        const text = lastMsg.text || lastMsg.body || '';
        const providerMessageId = lastMsg.id || lastMsg.messageId || data?.messageId;
        const status = lastMsg.status || 'delivered';

        if (fromPhone) {
          await processInboundWebhook(config.numberId, {
            from: fromPhone,
            text,
            providerMessageId,
            status,
            mediaUrl: lastMsg.mediaUrl || lastMsg.media,
            senderName: lastMsg.senderName || conv?.name,
            providerChatId: chatId,
          });
        }

        // Notify local frontend management clients
        await emitForChat(config, chatId, 'wa:conversation_update', {
          chatId,
          data,
          numberId: config.numberId,
        });
      } catch (err: any) {
        logger.error({ err: err.message, uid: config.uid }, 'Error processing update_conversation event');
      }
    });

    // 3. Conversations Ordering & Unread Sync (Server -> Client)
    socket.on('update_chat_list', async (data: any) => {
      logger.debug({ uid: config.uid }, 'Instant Broadcast: update_chat_list received');
      try {
        await ingestChatList(config, data);
      } catch (err: any) {
        logger.error({ err: err.message, uid: config.uid }, 'Error processing update_chat_list event');
      }
      emitToOwners(config.businessId, 'wa:chat_list_update', {
        numberId: config.numberId,
        data,
      });
    });

    // 4. Inbound Message Chime Alert (Server -> Client)
    socket.on('ring', (data: any) => {
      logger.info({ uid: config.uid, chatId: data?.chatId }, 'Instant Broadcast: incoming message chime (ring) received');
      void emitForChat(config, data?.chatId, 'wa:ring', {
        numberId: config.numberId,
        data,
      });
    });

    // 5. Contact & Phonebook Sync (Server -> Client)
    socket.on('update_chat_info', async (data: any) => {
      logger.info({ uid: config.uid, chatId: data?.chatId }, 'Instant Broadcast: update_chat_info received');
      try {
        const { updateConversationContactMeta } = await import('../../services/whatsapp.service');
        if (data?.chatId) {
          await updateConversationContactMeta(config.businessId, data.chatId, {
            pushName: data.name || data.pushName,
            profilePicUrl: data.profilePic || data.profilePicUrl,
          });
        }
        await emitForChat(config, data?.chatId, 'wa:chat_info_update', data);
      } catch (err: any) {
        logger.warn({ err: err.message }, 'Failed to update contact info from update_chat_info');
      }
    });

    socket.on('connect_error', (error: any) => {
      logger.warn({ uid: config.uid, err: error.message }, 'Instant Broadcast socket connection error');
    });

    socket.on('disconnect', (reason: string) => {
      logger.warn({ uid: config.uid, reason }, 'Disconnected from Instant Broadcast socket');
    });

    this.sockets.set(config.uid, socket);
    return socket;
  }

  /**
   * Polls IB's chat list with the integration token and feeds new incoming messages and tick
   * changes into the same path as the socket's `update_chat_list`. Only the newest message of
   * each chat is visible, so a burst of messages between two polls keeps just the last one.
   */
  private startPolling(config: InstantBroadcastSocketConfig): void {
    this.stopPolling(config.uid);
    if (!config.integrationToken || env.IB_CHAT_POLL_MS <= 0 || env.NODE_ENV === 'test') return;

    const seen = new Map<string, string>();
    this.seen.set(config.uid, seen);
    // Old chats replayed on the first poll are not news: only messages from the last 24 h are taken
    const since = Date.now() / 1000 - 24 * 3600;
    let busy = false;

    const tick = async () => {
      if (busy) return;
      busy = true;
      try {
        const { instantBroadcastAdapter } = await import('./instantbroadcast.adapter');
        const chats = await instantBroadcastAdapter.fetchChats(config.integrationToken!);
        const changed = chats.filter((chat) => {
          let last: any = chat?.last_message;
          if (typeof last === 'string') {
            try {
              last = JSON.parse(last);
            } catch {
              return false;
            }
          }
          const key = `${last?.metaChatId}|${last?.status}`;
          const id = String(chat?.chat_id ?? chat?.id);
          if (seen.get(id) === key) return false;
          seen.set(id, key);
          const ts = Number(last?.timestamp);
          return Number.isFinite(ts) ? ts >= since : true;
        });
        if (changed.length) await ingestChatList(config, changed);
      } catch (err: any) {
        logger.warn({ uid: config.uid, err: err.message }, 'Instant Broadcast chat poll failed');
        if (err.unauthorized) {
          this.stopPolling(config.uid);
          void setLiveStatus(config, 'revoked');
        }
      } finally {
        busy = false;
      }
    };

    void tick();
    const timer = setInterval(tick, env.IB_CHAT_POLL_MS);
    timer.unref?.();
    this.pollers.set(config.uid, timer);
  }

  private stopPolling(uid: string): void {
    const timer = this.pollers.get(uid);
    if (timer) clearInterval(timer);
    this.pollers.delete(uid);
    this.seen.delete(uid);
  }

  /**
   * Mark a chat as read via socket emit.
   */
  public markChatRead(uid: string, chatId: string): boolean {
    const socket = this.sockets.get(uid);
    if (!socket || !socket.connected) return false;
    socket.emit('mark_chat_read', { data: { chatId } });
    return true;
  }

  /**
   * Save an internal agent note on a chat via socket emit.
   */
  public saveChatNote(uid: string, chatId: string, note: string): boolean {
    const socket = this.sockets.get(uid);
    if (!socket || !socket.connected) return false;
    socket.emit('save_chat_note', { data: { chatId, note } });
    return true;
  }

  /**
   * Fetch active chats list via socket emit.
   */
  public getChats(uid: string, page = 1, limit = 50): boolean {
    const socket = this.sockets.get(uid);
    if (!socket || !socket.connected) return false;
    socket.emit('get_chats', { data: { limit, page } });
    return true;
  }

  /**
   * Disconnect all active sockets (used on server shutdown).
   */
  public disconnectAll(): void {
    for (const [uid, socket] of this.sockets.entries()) {
      try {
        socket.disconnect();
      } catch {}
    }
    this.sockets.clear();
    this.configs.clear();
    for (const uid of Array.from(this.pollers.keys())) this.stopPolling(uid);
  }
}

export const instantBroadcastSocket = new InstantBroadcastSocketManager();

