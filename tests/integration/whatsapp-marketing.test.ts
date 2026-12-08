import '../helpers/testEnv';

// No Redis in tests: record campaign jobs instead of queueing them
const queued: { queue: string; data: any; opts: any }[] = [];
jest.mock('bullmq', () => ({
  Queue: class {
    constructor(public name: string) {}
    add(_name: string, data: any, opts: any) {
      queued.push({ queue: this.name, data, opts });
      return Promise.resolve({ id: 'job' });
    }
    close() {
      return Promise.resolve();
    }
  },
  Worker: class {
    on() {
      return this;
    }
    close() {
      return Promise.resolve();
    }
  },
}));
import http from 'http';
import { AddressInfo } from 'net';
import { io as ioClient, Socket } from 'socket.io-client';
import { useTestDb } from '../helpers/db';
import { app, as, createCustomer, createPlatformAdmin, createUser, platformToken, seedWorld, serviceLine, tokenFor, World } from '../helpers/factory';
import { Bill, Campaign, MarketingOffer, User, WaConversation, WaMessage, WaNumber, WaTemplate } from '../../src/models';
import { processInboundWebhook, reconnectAllWaNumbers } from '../../src/services/whatsapp.service';
import { instantBroadcastSocket } from '../../src/integrations/instantbroadcast/instantbroadcast.socket';
import { initSocketServer } from '../../src/socket';
import { encryptData } from '../../src/utils';

async function waSetup(w: World) {
  const number = await WaNumber.create({
    businessId: w.business._id, phone: '+919800000099',
    instantBroadcast: { uid: 'ib-uid-1', userTokenEnc: encryptData('key'), webhookSecretEnc: encryptData('s3cret-for-tests-0001') },
    branchIds: [], status: 'active', lowBalance: false,
  });
  const template = await WaTemplate.create({
    businessId: w.business._id, numberId: number._id, name: 'offer', category: 'marketing', body: 'Hi {{1}}', variables: ['name'], status: 'approved',
  });
  const convA = await WaConversation.create({
    businessId: w.business._id, numberId: number._id, branchId: w.branchA._id, phone: w.customer.phone,
    customerId: w.customer._id, lastInboundAt: new Date(), unread: 2, contactMeta: { pushName: 'Priya S' },
  });
  const convB = await WaConversation.create({
    businessId: w.business._id, numberId: number._id, branchId: w.branchB._id, phone: '+919811100000',
    lastInboundAt: new Date(), unread: 1, contactMeta: { pushName: 'Walk-in Lead' },
  });
  return { number, template, convA, convB };
}

describe('WhatsApp inbox: branch scope', () => {
  useTestDb();
  let w: World;
  beforeEach(async () => {
    w = await seedWorld({ gst: false });
  });

  it('branch logins and managers see and act only on their own branches\' chats', async () => {
    const { convA, convB } = await waSetup(w);
    for (const token of [w.tokens.branchA, w.tokens.manager]) {
      const u = () => as(token);
      const list = await u().get('/whatsapp/conversations');
      expect(list.status).toBe(200);
      expect(list.body.map((c: any) => c._id)).toEqual([convA._id.toString()]);
      expect((await u().get(`/whatsapp/conversations?branchId=${w.branchB._id}`)).status).toBe(403);
      expect((await u().get(`/whatsapp/conversations/${convB._id}`)).status).toBe(404);
      expect((await u().get(`/whatsapp/messages?conversationId=${convB._id}`)).status).toBe(404);
      expect((await u().post('/whatsapp/messages', { conversationId: convB._id.toString(), text: 'hi' })).status).toBe(404);
      expect((await u().post(`/whatsapp/conversations/${convB._id}/read`)).status).toBe(404);
      expect((await u().post(`/whatsapp/conversations/${convB._id}/notes`, { note: 'x' })).status).toBe(404);
    }
    expect((await as(w.tokens.owner).get('/whatsapp/conversations')).body).toHaveLength(2);

    // own branch works end to end, with the full number inside the chat
    const open = await as(w.tokens.branchA).get(`/whatsapp/conversations/${convA._id}`);
    expect(open.body.customerId.phone).toBe('+919876543210');
    const sent = await as(w.tokens.branchA).post('/whatsapp/messages', { conversationId: convA._id.toString(), text: 'See you at 4' });
    expect(sent.status).toBe(201);
    expect(sent.body).toMatchObject({ direction: 'out', kind: 'text', status: 'sent', origin: 'inbox' });
  });

  it('messages come oldest → newest in pages, and loading them does not mark the chat read', async () => {
    const { convA } = await waSetup(w);
    for (let i = 1; i <= 5; i++) {
      await WaMessage.create({ businessId: w.business._id, conversationId: convA._id, direction: 'in', kind: 'text', text: `m${i}`, status: 'delivered', createdAt: new Date(Date.now() - (10 - i) * 1000) });
    }
    const latest = await as(w.tokens.owner).get(`/whatsapp/messages?conversationId=${convA._id}&limit=3`);
    expect(latest.body.map((m: any) => m.text)).toEqual(['m3', 'm4', 'm5']);
    const older = await as(w.tokens.owner).get(`/whatsapp/messages?conversationId=${convA._id}&limit=3&skip=3`);
    expect(older.body.map((m: any) => m.text)).toEqual(['m1', 'm2']);
    expect((await WaConversation.findOne({ _id: convA._id, businessId: w.business._id }))!.unread).toBe(2);

    const read = await as(w.tokens.owner).post(`/whatsapp/conversations/${convA._id}/read`);
    expect(read.body.unread).toBe(0);
  });

  it('filters by unread and searches by contact name, customer name or phone digits', async () => {
    const { convA, convB } = await waSetup(w);
    await WaConversation.updateOne({ _id: convA._id, businessId: w.business._id }, { unread: 0 });
    const o = () => as(w.tokens.owner);
    expect((await o().get('/whatsapp/conversations?unreadOnly=true')).body.map((c: any) => c._id)).toEqual([convB._id.toString()]);
    expect((await o().get('/whatsapp/conversations?search=walk-in')).body.map((c: any) => c._id)).toEqual([convB._id.toString()]);
    expect((await o().get('/whatsapp/conversations?search=priya shah')).body.map((c: any) => c._id)).toEqual([convA._id.toString()]);
    expect((await o().get('/whatsapp/conversations?search=98111')).body.map((c: any) => c._id)).toEqual([convB._id.toString()]);
  });

  it('outside the 24-hour window free text is refused; an approved template still goes', async () => {
    const { convA, template } = await waSetup(w);
    await WaConversation.updateOne({ _id: convA._id, businessId: w.business._id }, { lastInboundAt: new Date(Date.now() - 25 * 3600 * 1000) });
    const text = await as(w.tokens.owner).post('/whatsapp/messages', { conversationId: convA._id.toString(), text: 'hi' });
    expect(text.status).toBe(422);
    expect(text.body.error.code).toBe('WINDOW_CLOSED');
    const tmpl = await as(w.tokens.owner).post('/whatsapp/messages', { conversationId: convA._id.toString(), templateId: template._id.toString(), variables: ['Priya'] });
    expect(tmpl.status).toBe(201);
    expect(tmpl.body.kind).toBe('template');
  });
});

describe('WhatsApp webhooks: secret required', () => {
  useTestDb();
  let w: World;
  beforeEach(async () => {
    w = await seedWorld({ gst: false });
  });

  it('rejects a missing or wrong secret and accepts the right one (query or header)', async () => {
    const { number } = await waSetup(w);
    const url = `/webhooks/instantbroadcast/ib-uid-1`;
    const body = { from: '9811122222', text: 'Hi, price for keratin?', providerMessageId: 'wamid.1' };
    expect((await as().post(url, body)).status).toBe(401);
    expect((await as().post(`${url}?secret=wrong`, body)).status).toBe(401);
    expect(await WaMessage.countDocuments({ businessId: w.business._id, direction: 'in' })).toBe(0);

    expect((await as().post(`${url}?secret=s3cret-for-tests-0001`, body)).status).toBe(200);
    expect((await as().post(url, { ...body, providerMessageId: 'wamid.2' }).set('x-webhook-secret', 's3cret-for-tests-0001')).status).toBe(200);
    expect(await WaMessage.countDocuments({ businessId: w.business._id, direction: 'in' })).toBe(2);
    expect((await as().post(`/webhooks/instantbroadcast/${number._id}?secret=s3cret-for-tests-0001`, { ...body, providerMessageId: 'wamid.3' })).status).toBe(200);
  });

  it('configuring a number generates a strong secret and returns the webhook URL; saving again keeps it', async () => {
    const admin = await createPlatformAdmin();
    const cfg = { phone: '+919800000077', uid: 'ib-uid-9', userToken: 'key' };
    const first = await as(platformToken(admin)).post(`/admin/businesses/${w.business._id}/wa-config`, cfg);
    expect(first.status).toBe(200);
    expect(first.body.webhookUrl).toMatch(/^\/webhooks\/instantbroadcast\/ib-uid-9\?secret=[0-9a-f]{48}$/);
    const again = await as(platformToken(admin)).post(`/admin/businesses/${w.business._id}/wa-config`, cfg);
    expect(again.body.webhookUrl).toBe(first.body.webhookUrl);
  });
});

describe('WhatsApp sockets: events reach only the right branches', () => {
  useTestDb();
  let w: World;
  let server: http.Server;
  let url: string;
  const clients: Socket[] = [];

  beforeEach(async () => {
    w = await seedWorld({ gst: false });
    server = http.createServer(app);
    initSocketServer(server);
    await new Promise<void>((r) => server.listen(0, r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    clients.splice(0).forEach((c) => c.disconnect());
    await new Promise((r) => server.close(r));
  });

  const connect = (token: string) =>
    new Promise<Socket>((resolve, reject) => {
      const c = ioClient(url, { auth: { token }, transports: ['websocket'], reconnection: false, forceNew: true });
      clients.push(c);
      c.on('connect', () => resolve(c));
      c.on('connect_error', reject);
    });
  const collect = (c: Socket, event: string) => {
    const got: any[] = [];
    c.on(event, (p) => got.push(p));
    return got;
  };

  it('an inbound branch-A message goes to the owner and branch A, never to branch B', async () => {
    const { number, convA } = await waSetup(w);
    const [owner, branchA, branchB] = await Promise.all([connect(w.tokens.owner), connect(w.tokens.branchA), connect(w.tokens.branchB)]);
    const seen = { owner: collect(owner, 'wa:new_message'), a: collect(branchA, 'wa:new_message'), b: collect(branchB, 'wa:new_message') };

    await processInboundWebhook(number._id, { from: w.customer.phone, text: 'Running 10 min late', providerMessageId: 'wamid.late' });
    await new Promise((r) => setTimeout(r, 300));

    expect(seen.owner).toHaveLength(1);
    expect(seen.a).toHaveLength(1);
    expect(String(seen.a[0].conversationId)).toBe(convA._id.toString());
    expect(seen.a[0].message).toMatchObject({ direction: 'in', text: 'Running 10 min late' });
    expect(seen.b).toHaveLength(0);
  });

  it('refuses a deactivated user and a revoked session', async () => {
    const gone = await createUser(w.business._id, { role: 'manager', branchIds: [w.branchA._id] });
    const token = tokenFor(gone);
    await User.updateOne({ _id: gone._id, businessId: w.business._id }, { status: 'inactive' });
    await expect(connect(token)).rejects.toThrow();

    const revoked = await createUser(w.business._id, { role: 'manager', branchIds: [w.branchA._id] });
    const old = tokenFor(revoked);
    await as(w.tokens.owner).patch(`/business/managers/${revoked._id}`, { branchIds: [w.branchB._id.toString()] }); // bumps the session version
    await expect(connect(old)).rejects.toThrow();
  });
});

describe('Marketing offers on bills', () => {
  useTestDb();
  let w: World;
  const offer = (over: any = {}) => ({
    code: 'DIWALI25', title: 'Diwali 25 % off', discountType: 'percentage', discountValue: 2500, maxDiscountPaise: 150000,
    validFrom: '2026-01-01', validTill: '2099-12-31', usageLimitPerCustomer: 1, ...over,
  });
  const bill = (w: World, extra: any = {}) => ({
    customerId: w.customer._id.toString(), billedByStaffId: w.receptionist._id.toString(),
    lines: [serviceLine(w.haircut._id, w.stylist1._id)], payments: [{ mode: 'cash', amountPaise: 75000 }], ...extra,
  });
  beforeEach(async () => {
    w = await seedWorld({ gst: false });
  });

  it('percentages are basis points: above 10000 is refused', async () => {
    const r = await as(w.tokens.owner).post('/marketing/offers', offer({ discountValue: 25000 }));
    expect(r.status).toBe(400);
    expect(r.body.error.fields.discountValue).toMatch(/basis points/);
  });

  it('the server applies the offer, ignores a client discount, and does not hold it for the front-desk limit', async () => {
    const o = await as(w.tokens.owner).post('/marketing/offers', offer());
    expect(o.status).toBe(201);

    const preview = await as(w.tokens.branchA).post(`/branches/${w.branchA._id}/bills/preview`, bill(w, { marketingOffer: { code: 'diwali25' } }));
    expect(preview.body.offer).toMatchObject({ code: 'DIWALI25', discountPaise: 25000 });
    expect(preview.body.payablePaise).toBe(75000);
    expect(preview.body.needsApproval).toBe(false); // 25 % > the 10 % branch limit, but the owner's offer is pre-approved

    const b = await as(w.tokens.branchA).post(`/branches/${w.branchA._id}/bills`, bill(w, { marketingOffer: { code: 'DIWALI25', discountPaise: 99999 } }));
    expect(b.status).toBe(201);
    expect(b.body.status).toBe('paid');
    expect(b.body.totals).toMatchObject({ grossPaise: 100000, discountPaise: 25000, totalPaise: 75000, duePaise: 0 });
    expect(b.body.marketingOffer).toMatchObject({ code: 'DIWALI25', discountPaise: 25000 });
    expect((await MarketingOffer.findOne({ _id: o.body._id, businessId: w.business._id }))!.totalUsedCount).toBe(1);

    const again = await as(w.tokens.branchA).post(`/branches/${w.branchA._id}/bills`, bill(w, { marketingOffer: { code: 'DIWALI25' } }));
    expect(again.status).toBe(422); // once per customer
  });

  it('a held bill counts the offer only when approved; cancelling takes the use and conversion back', async () => {
    const o = await as(w.tokens.owner).post('/marketing/offers', offer({ usageLimitPerCustomer: 5 }));
    const { number, template } = await waSetup(w);
    const camp = await Campaign.create({
      businessId: w.business._id, name: 'Diwali', numberId: number._id, templateId: template._id,
      audience: { kind: 'selection', customerIds: [w.customer._id] }, status: 'completed', stats: { total: 1 },
    });
    const held = await as(w.tokens.branchA).post(`/branches/${w.branchA._id}/bills`, bill(w, {
      marketingOffer: { code: 'DIWALI25', campaignId: camp._id.toString() }, payments: [{ mode: 'cash', amountPaise: 50000 }],
    }));
    expect(held.body.status).toBe('awaiting_approval'); // part-paid
    expect((await MarketingOffer.findOne({ _id: o.body._id, businessId: w.business._id }))!.totalUsedCount).toBe(0);

    await as(w.tokens.manager).post(`/bills/${held.body._id}/decide`, { decision: 'approve' });
    expect((await MarketingOffer.findOne({ _id: o.body._id, businessId: w.business._id }))!.totalUsedCount).toBe(1);
    expect((await Campaign.findOne({ _id: camp._id, businessId: w.business._id }))!.stats.conversions).toMatchObject({ billsCount: 1, revenuePaise: 75000, discountGivenPaise: 25000 });

    await as(w.tokens.owner).post(`/bills/${held.body._id}/cancel`, { reason: 'Wrong customer' });
    expect((await MarketingOffer.findOne({ _id: o.body._id, businessId: w.business._id }))!.totalUsedCount).toBe(0);
    expect((await Campaign.findOne({ _id: camp._id, businessId: w.business._id }))!.stats.conversions!.billsCount).toBe(0);
  });

  it('unknown, expired or out-of-branch codes are refused; offers need a customer', async () => {
    await as(w.tokens.owner).post('/marketing/offers', offer({ code: 'OLD10', validFrom: '2020-01-01', validTill: '2020-12-31' }));
    await as(w.tokens.owner).post('/marketing/offers', offer({ code: 'VESUONLY', branchScope: [w.branchB._id.toString()] }));
    const b = (code: string) => as(w.tokens.branchA).post(`/branches/${w.branchA._id}/bills`, bill(w, { marketingOffer: { code } }));
    expect((await b('NOPE')).status).toBe(404);
    expect((await b('OLD10')).body.error.message).toBe('Offer has expired');
    expect((await b('VESUONLY')).body.error.message).toBe('Offer is not valid at this branch');

    const val = await as(w.tokens.branchA).post('/marketing/offers/validate', { code: 'NOPE', customerId: w.customer._id.toString(), grossPaise: 100000 });
    expect(val.status).toBe(404);
    expect(await Bill.countDocuments({ businessId: w.business._id })).toBe(0);
  });
});

describe('Marketing segments and campaigns: access', () => {
  useTestDb();
  let w: World;
  beforeEach(async () => {
    w = await seedWorld({ gst: false, managerFlags: { manageMarketing: false } });
  });

  it('owners build; managers view (build with manageMarketing); branch logins only validate codes', async () => {
    const { number, template } = await waSetup(w);
    const segs = await as(w.tokens.owner).get('/marketing/segments');
    expect(segs.status).toBe(200);
    expect(segs.body.predefined.length).toBeGreaterThan(0);

    const prev = await as(w.tokens.owner).post('/marketing/segments/preview', { criteria: { customerType: 'all' } });
    expect(prev.status).toBe(200);
    expect(prev.body).toMatchObject({ totalMatched: 1, eligibleForWa: 1, excludedOptOut: 0 });

    const seg = await as(w.tokens.owner).post('/marketing/segments', { name: 'Everyone', criteria: { customerType: 'all' } });
    expect(seg.status).toBe(201);

    const camp = await as(w.tokens.owner).post('/marketing/campaigns', {
      name: 'Diwali', numberId: number._id.toString(), templateId: template._id.toString(),
      audience: { kind: 'selection', customerIds: [w.customer._id.toString()] }, variableMap: { '1': '{{customer_name}}' },
    });
    expect(camp.status).toBe(201);
    expect(camp.body.status).toBe('draft');
    const sched = await as(w.tokens.owner).post(`/marketing/campaigns/${camp.body._id}/schedule`, { scheduledAt: '2099-11-05T10:00:00.000Z' });
    expect(sched.body.status).toBe('scheduled');
    expect(queued.some((q) => q.queue === 'campaign-send' && q.data.campaignId === camp.body._id)).toBe(true);
    expect((await as(w.tokens.owner).get(`/marketing/campaigns/${camp.body._id}/analytics`)).status).toBe(200);

    expect((await as(w.tokens.manager).get('/marketing/campaigns')).status).toBe(200);
    expect((await as(w.tokens.manager).post('/marketing/segments', { name: 'M', criteria: { customerType: 'all' } })).status).toBe(403);
    expect((await as(w.tokens.branchA).get('/marketing/campaigns')).status).toBe(403);
    expect((await as(w.tokens.branchA).get('/marketing/segments')).status).toBe(403);
  });

  it('the broadcast ledger pages and searches matching customers; unticked ones are left out of the audience', async () => {
    const { number, template } = await waSetup(w);
    const meera = await createCustomer(w.business._id, { name: 'Meera Singhania', phone: '+919811032908' });
    const rhea = await createCustomer(w.business._id, { name: 'Rhea Mehta', phone: '+919769281140' });
    await createCustomer(w.business._id, { name: 'Opted Out', phone: '+919800000099', waOptIn: false });

    const page = (body: object) => as(w.tokens.owner).post('/marketing/segments/preview/customers', { criteria: { customerType: 'all' }, ...body });
    const all = await page({ page: 1, limit: 2 });
    expect(all.status).toBe(200);
    expect(all.body.total).toBe(3); // the seeded customer, Meera, Rhea; never the opted-out one
    expect(all.body.customers).toHaveLength(2);
    expect((await page({ page: 2, limit: 2 })).body.customers).toHaveLength(1);
    expect((await page({ q: 'meera' })).body.customers.map((c: any) => c.name)).toEqual(['Meera Singhania']);
    expect((await page({ q: '97692 81' })).body.customers.map((c: any) => c.name)).toEqual(['Rhea Mehta']);
    expect((await page({ q: 'opted' })).body.total).toBe(0);
    expect((await as(w.tokens.branchA).post('/marketing/segments/preview/customers', { criteria: {} })).status).toBe(403);

    const camp = await as(w.tokens.owner).post('/marketing/campaigns', {
      name: 'All but Meera', numberId: number._id.toString(), templateId: template._id.toString(),
      audience: { kind: 'segment', segmentCriteria: { customerType: 'all' }, excludeCustomerIds: [meera._id.toString()] },
    });
    expect(camp.status).toBe(201);
    expect(camp.body.stats.total).toBe(2);
    const saved = await Campaign.findOne({ _id: camp.body._id, businessId: w.business._id });
    expect(saved!.audience.excludeCustomerIds!.map(String)).toEqual([meera._id.toString()]);
    expect(rhea).toBeTruthy();
  });
});

describe('WhatsApp across businesses: each owner sees only their own number and chats', () => {
  useTestDb();
  let w: World;
  let server: http.Server;
  let url: string;
  const clients: Socket[] = [];

  beforeEach(async () => {
    w = await seedWorld({ gst: false });
    server = http.createServer(app);
    initSocketServer(server);
    await new Promise<void>((r) => server.listen(0, r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    clients.splice(0).forEach((c) => c.disconnect());
    await new Promise((r) => server.close(r));
  });

  const connect = (token: string) =>
    new Promise<Socket>((resolve, reject) => {
      const c = ioClient(url, { auth: { token }, transports: ['websocket'], reconnection: false, forceNew: true });
      clients.push(c);
      c.on('connect', () => resolve(c));
      c.on('connect_error', reject);
    });

  it('webhooks land in the number\'s own business; REST, sends and live events never cross over', async () => {
    const { number: numA } = await waSetup(w); // Glamour Studio, uid ib-uid-1
    const numB = await WaNumber.create({
      businessId: w.otherBusiness._id, phone: '+919800000088', branchIds: [w.otherBranch._id],
      instantBroadcast: { uid: 'ib-uid-rival', userTokenEnc: encryptData('key'), webhookSecretEnc: encryptData('rival-secret-000001') },
      status: 'active', lowBalance: false,
    });
    const ownerA = await connect(w.tokens.owner);
    const ownerB = await connect(w.tokens.otherOwner);
    const seenA: any[] = [];
    const seenB: any[] = [];
    ownerA.on('wa:new_message', (p) => seenA.push(p));
    ownerB.on('wa:new_message', (p) => seenB.push(p));

    // the same customer phone writes to both salons
    await as().post('/webhooks/instantbroadcast/ib-uid-1?secret=s3cret-for-tests-0001', { from: '+919777700000', text: 'Hi Glamour', providerMessageId: 'wamid.x1' });
    await as().post('/webhooks/instantbroadcast/ib-uid-rival?secret=rival-secret-000001', { from: '+919777700000', text: 'Hi Rival', providerMessageId: 'wamid.x2' });
    // each number's secret works only for that number
    expect((await as().post('/webhooks/instantbroadcast/ib-uid-rival?secret=s3cret-for-tests-0001', { from: '1', text: 'x' })).status).toBe(401);
    await new Promise((r) => setTimeout(r, 300));

    expect(seenA.map((p) => p.message.text)).toEqual(['Hi Glamour']);
    expect(seenB.map((p) => p.message.text)).toEqual(['Hi Rival']);

    const listA = (await as(w.tokens.owner).get('/whatsapp/conversations')).body;
    const listB = (await as(w.tokens.otherOwner).get('/whatsapp/conversations')).body;
    expect(listB).toHaveLength(1);
    expect(String(listB[0].numberId)).toBe(numB._id.toString());
    expect(String(listB[0].branchId)).toBe(w.otherBranch._id.toString());
    expect(listA.every((c: any) => String(c.numberId) === numA._id.toString())).toBe(true);

    // a rival owner can't open, read or reply to Glamour's chat, even with its id
    const glamourChat = listA.find((c: any) => c.phone === '+919777700000');
    expect((await as(w.tokens.otherOwner).get(`/whatsapp/conversations/${glamourChat._id}`)).status).toBe(404);
    expect((await as(w.tokens.otherOwner).get(`/whatsapp/messages?conversationId=${glamourChat._id}`)).status).toBe(404);
    expect((await as(w.tokens.otherOwner).post('/whatsapp/messages', { conversationId: glamourChat._id, text: 'hi' })).status).toBe(404);
    expect((await as(w.tokens.otherOwner).get('/whatsapp/templates')).body).toHaveLength(0);

    // replies go out from each salon's own number and only reach that salon's screens
    seenA.length = 0;
    seenB.length = 0;
    await as(w.tokens.otherOwner).post('/whatsapp/messages', { conversationId: listB[0]._id, text: 'Hello from Rival' });
    await new Promise((r) => setTimeout(r, 200));
    expect(seenB.map((p) => p.message.text)).toEqual(['Hello from Rival']);
    expect(seenA).toHaveLength(0);
  });
});

describe('WhatsApp accounts: one business per account', () => {
  useTestDb();
  let w: World;
  beforeEach(async () => {
    w = await seedWorld({ gst: false });
  });
  afterEach(() => jest.restoreAllMocks());

  it('refuses a uid or phone already connected to another business; the same business can re-save', async () => {
    const connect = jest.spyOn(instantBroadcastSocket, 'connectAccount').mockImplementation(() => ({}) as any);
    const admin = as(platformToken(await createPlatformAdmin()));
    const cfg = { phone: '+919800000077', uid: 'ib-uid-9', userToken: 'key' };
    expect((await admin.post(`/admin/businesses/${w.business._id}/wa-config`, cfg)).status).toBe(200);
    expect((await admin.post(`/admin/businesses/${w.business._id}/wa-config`, cfg)).status).toBe(200);

    const sameUid = await admin.post(`/admin/businesses/${w.otherBusiness._id}/wa-config`, { ...cfg, phone: '+919800000066' });
    expect(sameUid.status).toBe(409);
    expect(sameUid.body.error).toMatchObject({ code: 'ALREADY_EXISTS', message: 'This WhatsApp account is already connected to another business', fields: { uid: 'Already used by another business' } });
    const samePhone = await admin.post(`/admin/businesses/${w.otherBusiness._id}/wa-config`, { ...cfg, uid: 'ib-uid-other' });
    expect(samePhone.body.error.fields).toEqual({ phone: 'Already used by another business' });
    expect(await WaNumber.countDocuments({ businessId: w.otherBusiness._id })).toBe(0);
    expect(connect).toHaveBeenCalledTimes(2);
  });

  it('a uid saved twice before this check drops the webhook instead of guessing the salon', async () => {
    for (const businessId of [w.business._id, w.otherBusiness._id]) {
      await WaNumber.create({
        businessId, phone: `+9198000000${businessId === w.business._id ? '11' : '22'}`, status: 'active', lowBalance: false, branchIds: [],
        instantBroadcast: { uid: 'shared-uid', userTokenEnc: encryptData('key'), webhookSecretEnc: encryptData('shared-secret-00001') },
      });
    }
    const r = await as().post('/webhooks/instantbroadcast/shared-uid?secret=shared-secret-00001', { from: '+919777700000', text: 'hi', providerMessageId: 'wamid.s1' });
    expect(r.status).toBe(200);
    expect(await WaMessage.countDocuments({ businessId: { $in: [w.business._id, w.otherBusiness._id] } })).toBe(0);
  });

  it('server start reconnects every active number of every business', async () => {
    const connect = jest.spyOn(instantBroadcastSocket, 'connectAccount').mockImplementation(() => ({}) as any);
    await waSetup(w);
    await WaNumber.create({
      businessId: w.otherBusiness._id, phone: '+919800000088', status: 'active', lowBalance: false, branchIds: [],
      instantBroadcast: { uid: 'ib-uid-rival', userTokenEnc: encryptData('rival-token'), webhookSecretEnc: encryptData('rival-secret-000001') },
    });
    await WaNumber.create({
      businessId: w.otherBusiness._id, phone: '+919800000089', status: 'error', lowBalance: false, branchIds: [],
      instantBroadcast: { uid: 'ib-uid-broken', userTokenEnc: encryptData('x'), webhookSecretEnc: encryptData('broken-secret-00001') },
    });
    expect(await reconnectAllWaNumbers()).toBe(2);
    expect(connect.mock.calls.map((c) => [c[0].uid, c[0].userToken, c[0].businessId]).sort()).toEqual([
      ['ib-uid-1', 'key', w.business._id.toString()],
      ['ib-uid-rival', 'rival-token', w.otherBusiness._id.toString()],
    ]);
  });

  it('the same provider message id in two businesses is stored for both', async () => {
    const { number } = await waSetup(w);
    const rival = await WaNumber.create({
      businessId: w.otherBusiness._id, phone: '+919800000088', status: 'active', lowBalance: false, branchIds: [w.otherBranch._id],
      instantBroadcast: { uid: 'ib-uid-rival', userTokenEnc: encryptData('key'), webhookSecretEnc: encryptData('rival-secret-000001') },
    });
    await WaMessage.init();
    await processInboundWebhook(number._id, { from: '+919777700000', text: 'one', providerMessageId: 'wamid.same' });
    await processInboundWebhook(rival._id, { from: '+919777700000', text: 'two', providerMessageId: 'wamid.same' });
    await processInboundWebhook(rival._id, { from: '+919777700000', text: 'two again', providerMessageId: 'wamid.same' }); // retry: ignored
    expect(await WaMessage.countDocuments({ businessId: w.business._id, providerMessageId: 'wamid.same' })).toBe(1);
    expect(await WaMessage.countDocuments({ businessId: w.otherBusiness._id, providerMessageId: 'wamid.same' })).toBe(1);
  });
});

describe('WhatsApp live account: provider rejections are not reported as sent', () => {
  useTestDb();
  let w: World;
  const realFetch = global.fetch;
  beforeEach(async () => {
    w = await seedWorld({ gst: false });
  });
  afterEach(() => {
    global.fetch = realFetch;
  });

  async function liveSetup() {
    const s = await waSetup(w);
    await WaNumber.updateOne({ _id: s.number._id, businessId: w.business._id }, { 'instantBroadcast.userTokenEnc': encryptData('live-token') });
    return s;
  }

  it('Meta refusing a template (HTTP 200, success false) saves the message as failed with the reason', async () => {
    const { convA, template } = await liveSetup();
    global.fetch = jest.fn().mockResolvedValue(new Response(
      JSON.stringify({ success: false, message: '(#131008) Required parameter is missing', refunded: true }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )) as any;
    const res = await as(w.tokens.owner).post('/whatsapp/messages', { conversationId: convA._id.toString(), templateId: template._id.toString(), variables: [] });
    expect(res.status).toBe(201);
    expect(res.body.status).toBe('failed');
    expect(res.body.error).toBe('(#131008) Required parameter is missing');
  });

  it('an accepted send keeps the WhatsApp message id; a network error is failed, not simulated', async () => {
    const { convA } = await liveSetup();
    global.fetch = jest.fn().mockResolvedValue(new Response(
      JSON.stringify({ success: true, messageId: 'wamid.live1' }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )) as any;
    const ok = await as(w.tokens.owner).post('/whatsapp/messages', { conversationId: convA._id.toString(), text: 'hello' });
    expect(ok.body).toMatchObject({ status: 'sent', providerMessageId: 'wamid.live1' });

    global.fetch = jest.fn().mockRejectedValue(new Error('getaddrinfo ENOTFOUND')) as any;
    const down = await as(w.tokens.owner).post('/whatsapp/messages', { conversationId: convA._id.toString(), text: 'hello again' });
    expect(down.body.status).toBe('failed');
    expect(down.body.error).toMatch(/unreachable/);
  });

  it('a live account whose template list cannot be read gets no made-up templates', async () => {
    const { number } = await liveSetup();
    global.fetch = jest.fn().mockResolvedValue(new Response('<!doctype html>', { status: 200, headers: { 'Content-Type': 'text/html' } })) as any;
    const admin = await createPlatformAdmin();
    await as(platformToken(admin)).post(`/admin/businesses/${w.business._id}/wa-config`, { phone: '+919800000099', uid: 'ib-uid-1', userToken: 'live-token' });
    expect(await WaTemplate.countDocuments({ businessId: w.business._id, numberId: number._id, name: 'booking_confirmation' })).toBe(0);
  });
});

describe('WhatsApp chats always land in a real branch', () => {
  useTestDb();
  let w: World;
  beforeEach(async () => {
    w = await seedWorld({ gst: false });
  });

  it('a number with no branches files new chats under a branch of the business, never the business id', async () => {
    const { number } = await waSetup(w);
    const { defaultChatBranchId } = await import('../../src/services/whatsapp.service');
    const branchIds = [w.branchA._id.toString(), w.branchB._id.toString()];

    expect(branchIds).toContain(String(await defaultChatBranchId(w.business._id, { branchIds: [] })));
    expect(String(await defaultChatBranchId(w.business._id, { branchIds: [w.branchB._id] }))).toBe(w.branchB._id.toString());

    await processInboundWebhook(number._id, { from: '+919700011122', text: 'new person', providerMessageId: 'wamid.newp' });
    const conv = await WaConversation.findOne({ businessId: w.business._id, phone: '+919700011122' });
    expect(branchIds).toContain(conv!.branchId.toString());
    expect(conv!.branchId.toString()).not.toBe(w.business._id.toString());
  });
});

describe('Instant Broadcast update_chat_list (real payload shape, captured 2026-11-03)', () => {
  useTestDb();
  let w: World;
  beforeEach(async () => {
    w = await seedWorld({ gst: false });
  });

  const chatItem = (last: Record<string, unknown>) => ({
    id: 1274086, chat_id: 'jjDijSSIiUII', sender_name: 'shivam', sender_mobile: '917016620542', is_group: 0,
    last_message: JSON.stringify({ senderMobile: '917016620542', senderName: 'shivam', origin: 'meta', ...last }),
  });

  it('stores an incoming message once, links the customer, and moves our sent message\'s tick forward only', async () => {
    const { number } = await waSetup(w);
    const { ingestChatList } = await import('../../src/integrations/instantbroadcast/instantbroadcast.socket');
    const config = { uid: 'ib-uid-1', userToken: 'key', businessId: w.business._id.toString(), numberId: number._id.toString() };
    const customer = await as(w.tokens.owner).post('/customers', { name: 'Shivam', phone: '+917016620542' });
    expect(customer.status).toBe(201);

    const incoming = chatItem({ type: 'text', metaChatId: 'wamid.IN1', route: 'INCOMING', status: '', text: { preview_url: true, body: 'Hii' } });
    await ingestChatList(config, [incoming]);
    await ingestChatList(config, [incoming]); // IB repeats the list
    const msgs = await WaMessage.find({ businessId: w.business._id, providerMessageId: 'wamid.IN1' });
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toMatchObject({ direction: 'in', text: 'Hii' });
    const conv = await WaConversation.findOne({ businessId: w.business._id, _id: msgs[0].conversationId });
    expect(conv!.customerId?.toString()).toBe(customer.body._id);
    expect(conv!.providerChatId).toBe('jjDijSSIiUII');

    await WaMessage.create({ businessId: w.business._id, conversationId: conv!._id, direction: 'out', kind: 'text', text: 'ok', status: 'sent', providerMessageId: 'wamid.OUT1' });
    const out = (status: string) => chatItem({ type: 'text', metaChatId: 'wamid.OUT1', route: 'OUTGOING', status });
    await ingestChatList(config, [out('delivered')]);
    await ingestChatList(config, [out('sent')]); // stale repeat
    expect((await WaMessage.findOne({ businessId: w.business._id, providerMessageId: 'wamid.OUT1' }))!.status).toBe('delivered');
    await ingestChatList(config, [out('read')]);
    expect((await WaMessage.findOne({ businessId: w.business._id, providerMessageId: 'wamid.OUT1' }))!.status).toBe('read');

    // A replayed old chat keeps its real time, so its 24-hour window stays closed
    const twoDaysAgo = Math.floor(Date.now() / 1000) - 2 * 86400;
    await ingestChatList(config, [{ ...chatItem({ type: 'text', metaChatId: 'wamid.OLD', route: 'INCOMING', timestamp: twoDaysAgo, text: { body: 'old' } }), sender_mobile: '919811122233' }]);
    const old = await WaMessage.findOne({ businessId: w.business._id, providerMessageId: 'wamid.OLD' });
    expect(old!.createdAt.getTime()).toBe(twoDaysAgo * 1000);
    const oldConv = await WaConversation.findOne({ businessId: w.business._id, _id: old!.conversationId });
    expect(oldConv!.lastInboundAt!.getTime()).toBe(twoDaysAgo * 1000);

    // An outgoing message we never sent (e.g. typed in IB's own dashboard) is not invented
    await ingestChatList(config, [chatItem({ type: 'template', metaChatId: 'wamid.DASH', route: 'OUTGOING', status: 'sent' })]);
    expect(await WaMessage.countDocuments({ businessId: w.business._id, providerMessageId: 'wamid.DASH' })).toBe(0);
  });

  it('stores an incoming image with its link, and a replayed one never bumps unread again', async () => {
    const { number } = await waSetup(w);
    const { ingestChatList } = await import('../../src/integrations/instantbroadcast/instantbroadcast.socket');
    const config = { uid: 'ib-uid-1', userToken: 'key', businessId: w.business._id.toString(), numberId: number._id.toString() };
    const link = 'https://instantbroadcast.in/meta-media/abc.jpeg';
    // Shape seen live 2026-11-13: empty text body, the link under msgContext.image
    const image = chatItem({
      type: 'image', metaChatId: 'wamid.IMG1', route: 'INCOMING', status: '',
      msgContext: { type: 'image', image: { link, caption: 'my hair' } }, text: { body: '' },
    });
    await ingestChatList(config, [image]);
    await ingestChatList(config, [image]); // IB repeats the list after every mark-read
    await ingestChatList(config, [image]);
    const msgs = await WaMessage.find({ businessId: w.business._id, providerMessageId: 'wamid.IMG1' });
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toMatchObject({ kind: 'media', mediaUrl: link, mediaType: 'image', text: 'my hair' });
    const conv = await WaConversation.findOne({ businessId: w.business._id, _id: msgs[0].conversationId });
    expect(conv!.unread).toBe(1);

    // A type we can't show is stored as a placeholder, so it is counted once too
    const where = chatItem({ type: 'location', metaChatId: 'wamid.LOC1', route: 'INCOMING', status: '', msgContext: { type: 'location', location: {} }, text: { body: '' } });
    await ingestChatList(config, [where]);
    await ingestChatList(config, [where]);
    expect(await WaMessage.findOne({ businessId: w.business._id, providerMessageId: 'wamid.LOC1' })).toMatchObject({ kind: 'text', text: '[location]' });
    expect((await WaConversation.findOne({ businessId: w.business._id, _id: conv!._id }))!.unread).toBe(2);
  });
});

describe('Instant Broadcast integration token (ibit_): templates and credential checks', () => {
  useTestDb();
  let w: World;
  const realFetch = global.fetch;
  const json = (body: any, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  // Answers like the live IB API (2026-12-07): send_templet with an unknown name proves the API key;
  // dashboard routes need the ibit_ token and answer 200 { success: 0, logout } to anything else.
  const ibApi = (opts: { uid?: string; badKey?: boolean } = {}) =>
    jest.fn(async (url: string, init?: any) => {
      const u = String(url);
      const ibit = u.includes('token=ibit_good');
      if (u.includes('/api/v1/send_templet') && JSON.parse(init.body).templetName === '__glox_key_check__') {
        return opts.badKey ? json({ success: false, message: 'Invalid API keys found' }, 401)
          : json({ success: false, message: 'Template "__glox_key_check__" not found under WABA 1435071651924030' });
      }
      if (!ibit) return json({ success: 0, msg: 'Your session has expired. Please log in again.', logout: true });
      if (u.includes('/api/user/get_me')) return json({ success: true, data: { uid: opts.uid || 'ib-uid-live' } });
      if (u.includes('/api/user/get_my_meta_templets')) {
        return json({ success: true, data: [
          { name: 'appointment_confirmed_short_format', status: 'APPROVED', category: 'UTILITY', language: 'en_US',
            components: [{ type: 'BODY', text: 'Your appointment {{1}} has been CONFIRMED\n{{2}}\n{{3}}' }, { type: 'BUTTONS', buttons: [{ type: 'URL' }] }] },
          { name: 'instant_image_template', status: 'APPROVED', category: 'MARKETING', language: 'en_US',
            components: [{ type: 'HEADER', format: 'IMAGE' }, { type: 'BODY', text: 'Hi {{1}}' }] },
          { name: 'old_rejected', status: 'REJECTED', category: 'UTILITY', language: 'en', components: [{ type: 'BODY', text: 'x' }] },
        ] });
      }
      return json({ success: false, msg: 'Route not found' }, 404);
    }) as any;

  beforeEach(async () => {
    w = await seedWorld({ gst: false });
    jest.spyOn(instantBroadcastSocket, 'connectAccount').mockImplementation(() => ({}) as any);
  });
  afterEach(() => {
    global.fetch = realFetch;
    jest.restoreAllMocks();
  });

  const cfg = { phone: '+919933336004', uid: 'ib-uid-live', userToken: 'live-api-key' };

  it('Super Admin adds the ibit_ token: templates are synced with header type, and the token can be added later on its own', async () => {
    global.fetch = ibApi();
    const admin = as(platformToken(await createPlatformAdmin()));

    // Without the token: saved, but the sync says why it got nothing (no silent empty list)
    const first = await admin.post(`/admin/businesses/${w.business._id}/wa-config`, cfg);
    expect(first.status).toBe(200);
    expect(first.body.templateSync).toMatchObject({ ok: false, count: 0, error: expect.stringMatching(/integration token/) });
    expect(first.body.instantBroadcast).toEqual({ uid: 'ib-uid-live', wabaId: '1435071651924030' });
    expect(JSON.stringify(first.body)).not.toMatch(/Enc"/);

    // Only phone + token: the API key, uid and branches stay
    const second = await admin.post(`/admin/businesses/${w.business._id}/wa-config`, { phone: cfg.phone, integrationToken: 'ibit_good' });
    expect(second.status).toBe(200);
    expect(second.body).toMatchObject({ hasIntegrationToken: true, templateSync: { ok: true, count: 3 } });
    const n = await WaNumber.findOne({ businessId: w.business._id, phone: cfg.phone });
    expect(n!.instantBroadcast!.uid).toBe('ib-uid-live');
    expect(n!.instantBroadcast!.integrationTokenEnc).toBeTruthy();

    const tpl = await WaTemplate.findOne({ businessId: w.business._id, name: 'instant_image_template' });
    expect(tpl).toMatchObject({ status: 'approved', category: 'marketing', headerType: 'image', variables: ['1'] });
    expect(await WaTemplate.findOne({ businessId: w.business._id, name: 'appointment_confirmed_short_format' })).toMatchObject({ buttonCount: 1, variables: ['1', '2', '3'] });
    expect((await WaTemplate.findOne({ businessId: w.business._id, name: 'old_rejected' }))!.status).toBe('rejected');

    const list = await admin.get(`/admin/businesses/${w.business._id}/wa-config`);
    expect(list.status).toBe(200);
    expect(list.body[0]).toMatchObject({ phone: cfg.phone, hasIntegrationToken: true, wabaId: '1435071651924030' });
  });

  it('refuses a bad API key, a refused token, and a token of another account', async () => {
    const admin = as(platformToken(await createPlatformAdmin()));
    global.fetch = ibApi({ badKey: true });
    const bad = await admin.post(`/admin/businesses/${w.business._id}/wa-config`, cfg);
    expect(bad.status).toBe(422);
    expect(bad.body.error.fields).toHaveProperty('apiKey');

    global.fetch = ibApi();
    const refused = await admin.post(`/admin/businesses/${w.business._id}/wa-config`, { ...cfg, integrationToken: 'ibit_expired' });
    expect(refused.status).toBe(422);
    expect(refused.body.error.fields).toHaveProperty('integrationToken');

    global.fetch = ibApi({ uid: 'someone-else' });
    const other = await admin.post(`/admin/businesses/${w.business._id}/wa-config`, { ...cfg, integrationToken: 'ibit_good' });
    expect(other.status).toBe(422);
    expect(other.body.error.message).toMatch(/different Instant Broadcast account/);
    expect(await WaNumber.countDocuments({ businessId: w.business._id, phone: cfg.phone })).toBe(0);
  });

  it('the owner sync reports a missing token as an error instead of an empty list', async () => {
    global.fetch = ibApi();
    const { number } = await waSetup(w);
    await WaNumber.updateOne({ _id: number._id, businessId: w.business._id }, { 'instantBroadcast.userTokenEnc': encryptData('live-api-key') });
    const res = await as(w.tokens.owner).post('/whatsapp/templates/sync', { numberId: number._id.toString() });
    expect(res.status).toBe(422);
    expect(res.body.error.message).toMatch(/integration token/);
  });

  it('a template send carries the header media and the chatbot flag; a closed window gets a clear reason', async () => {
    const { instantBroadcastAdapter } = await import('../../src/integrations/instantbroadcast/instantbroadcast.adapter');
    const calls: any[] = [];
    global.fetch = jest.fn(async (_u: string, init: any) => {
      calls.push(JSON.parse(init.body));
      return calls.length === 1
        ? json({ success: true, messageId: 'wamid.T1' })
        : json({ success: false, error: 'CUSTOMER_SERVICE_WINDOW_CLOSED', message: 'Message failed: ...' }, 400);
    }) as any;
    const sent = await instantBroadcastAdapter.sendMessage({ apiKey: 'live-api-key', phone: '+919811100000', templateName: 'instant_image_template', templateCategory: 'marketing', variables: ['Asha'], mediaUrl: 'https://cdn.example/x.png' });
    expect(sent).toMatchObject({ success: true, costPaise: 237 });
    expect(calls[0]).toMatchObject({ templetName: 'instant_image_template', mediaUri: 'https://cdn.example/x.png', should_disable: false, exampleArr: ['Asha'] });

    const text = await instantBroadcastAdapter.sendMessage({ apiKey: 'live-api-key', phone: '+919811100000', text: 'hi' });
    expect(text).toMatchObject({ success: false, errorCode: 'WINDOW_CLOSED', error: expect.stringMatching(/24-hour reply window is closed/) });
  });
});
