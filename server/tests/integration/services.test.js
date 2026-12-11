import assert from 'node:assert/strict';
import {Buffer} from 'node:buffer';
import {crc32} from 'node:zlib';
import { once } from 'node:events';
import { test } from 'node:test';
import express from 'express';
import {createBlobStore} from '../../src/blob-store.js';
import processor from '../../../functions/thumbnail/processor.cjs';
import { createAccountApp } from '../../src/account-app.js';
import { createApp } from '../../src/app.js';
import { createPool } from '../../src/db.js';
import { migrate } from '../../scripts/migrate.js';
import { seedCatalog } from '../../scripts/seed-catalog.js';
import { createDisposableDatabase } from '../helpers/test-db.js';
import { createVerifiedSession, startOtpWebhook, syntheticIdentity } from '../helpers/email-auth-fixture.js';

const secret = 'integration-service-credential-0123456789abcdef';

test('combined migrations and catalog use real account HTTP identity, then fail closed on outage', async (t) => {
  const db = await createDisposableDatabase(process.env.TEST_DATABASE_URL);
  const pool = createPool(db.url);
  const servers = [];
  const logs = [];
  const buildSha = 'abcdef1234567890';
  t.after(async () => {
    for (const server of servers) {
      if (server.listening) await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
    }
    await pool.end();
    await db.drop();
  });
  const applied = await migrate(pool);
  assert.ok(applied.includes('001_accounts.sql'));
  assert.ok(applied.includes('002_catalog.sql'));
  assert.deepEqual(await migrate(pool), []);
  await seedCatalog(pool);
  const listen = async (app) => {
    const server = app.listen(0, '127.0.0.1');
    servers.push(server);
    await once(server, 'listening');
    return { server, url: `http://127.0.0.1:${server.address().port}` };
  };
  const webhook = await startOtpWebhook();
  t.after(() => webhook.close());
  const account = await listen(createAccountApp({ pool, internalServiceToken: secret, buildSha, otpEnv: webhook.otpEnv, log: entry => logs.push(entry) }));
  const objects=new Map();
  let failStorage=false;
  let holdUpload=null;
  // Explicit local Blob protocol stub, not Azure. Real REST client is exercised through HTTP.
  const blobApp=express();blobApp.use(express.raw({type:()=>true,limit:'6mb'}));
  blobApp.use(async(req,res)=>{
    assert.equal(req.get('Authorization'),'Bearer synthetic-storage-test-token');
    const key=req.path.replace(/^\/(?:evidence\/)?/,'');
    if(req.method==='PUT'){
      if(failStorage)return res.sendStatus(503);
      if(objects.has(key))return res.sendStatus(412);
      assert.equal(req.get('If-None-Match'),'*');
      objects.set(key,{bytes:req.body,contentType:req.get('Content-Type'),etag:'"synthetic"'});
      if(holdUpload)await holdUpload();
      return res.status(201).set('ETag','"synthetic"').end();
    }
    if(req.method==='DELETE'){objects.delete(key);return res.status(202).end();}
    const object=objects.get(key);
    if(!object)return res.status(404).end();
    res.set({'Content-Type':object.contentType,ETag:object.etag}).send(object.bytes);
  });
  const blob=await listen(blobApp);
  const evidenceStore=createBlobStore({accountUrl:blob.url,allowLoopback:true,inlineThumbnails:false,getToken:async()=>'synthetic-storage-test-token'});
  const booking = await listen(createApp({ pool, accountServiceUrl: account.url, internalServiceToken: secret, evidenceStore, buildSha, log: entry => logs.push(entry) }));
  const post = (url, path, body, token) => fetch(url + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  const input = syntheticIdentity('int1', { prefix: 'int', domain: 'example.com', password: 'integration-only-passphrase' });
  input.name = 'Synthetic Farmer';
  const session = await createVerifiedSession(account.url, { ...input, webhook });
  const services = await fetch(booking.url + '/api/services');
  assert.equal(services.status, 200);
  assert.equal((await services.json()).items.length, 3);
  const fieldResponse = await post(booking.url, '/api/fields', { name: 'Ruộng demo', locality: 'Địa bàn mô phỏng', areaM2: 12000 }, session.token);
  assert.equal(fieldResponse.status, 201);
  const { field } = await fieldResponse.json();
  // Whole booking/job timeline stays ahead of the server clock; the recruitment window must still cover the package.
  const windowBase = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
  windowBase.setUTCHours(8, 0, 0, 0);
  const request = { fieldId: field.id, serviceId: '00000000-0000-4000-8000-000000000102', startAt: windowBase.toISOString(), endAt: new Date(windowBase.getTime() + 4 * 60 * 60 * 1000).toISOString() };
  const createOrder = (token = session.token, { requestId, idempotencyKey = 'live-http-booking-key-0001' } = {}) => fetch(booking.url + '/api/bookings', {
    method: 'POST', headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      'Idempotency-Key': idempotencyKey,
      ...(requestId ? { 'X-Request-ID': requestId } : {}),
    }, body: JSON.stringify(request),
  });
  const bookingTraceId = 'cl08-booking-0001';
  const order = await createOrder(session.token, { requestId: bookingTraceId });
  assert.equal(order.status, 201);
  assert.equal(order.headers.get('x-request-id'), bookingTraceId);
  const bookingTraceLogs = logs.filter(entry => entry.requestId === bookingTraceId);
  assert.deepEqual(bookingTraceLogs.map(entry => entry.service).sort(), ['account-service', 'booking-service']);
  assert.ok(bookingTraceLogs.every(entry => entry.buildSha === buildSha));
  assert.equal(bookingTraceLogs.find(entry => entry.service === 'account-service').status, 200);
  assert.equal(bookingTraceLogs.find(entry => entry.service === 'booking-service').status, 201);
  const original = await order.json();
  assert.deepEqual(await (await createOrder()).json(), original);
  assert.equal(original.booking.totalVnd, '1440000');
  const mine = await fetch(booking.url + '/api/fields', { headers: { Authorization: `Bearer ${session.token}` } });
  assert.equal((await mine.json()).items.length, 1);
  const gatewayLogin = await post(booking.url, '/api/auth/login', { email: input.email, password: input.password });
  assert.equal(gatewayLogin.status, 200);
  const gatewaySession = await gatewayLogin.json();
  assert.equal((await fetch(booking.url + '/api/me', { headers: { Authorization: `Bearer ${gatewaySession.token}` } })).status, 200);
  assert.equal((await post(booking.url, '/api/machines', { name: 'Máy demo', type: 'harvester' }, session.token)).status, 403);
  const other = syntheticIdentity('other', { prefix: 'oth', domain: 'example.com', password: input.password });
  const second = await createVerifiedSession(account.url, { ...other, webhook });
  const theirs = await fetch(booking.url + '/api/fields', { headers: { Authorization: `Bearer ${second.token}` } });
  assert.deepEqual((await theirs.json()).items, []);
  const coopInput = syntheticIdentity('coop', { prefix: 'coop', domain: 'example.com', password: input.password });
  coopInput.email = 'synthetic-coop@example.com';
  coopInput.name = 'HTX mô phỏng';
  const coopSession = await createVerifiedSession(booking.url, { ...coopInput, pool, roles: ['coop'], webhook });
  const coopId = coopSession.id;
  const coordinatorRead = (path, token) => fetch(booking.url + path, { headers: { Authorization: 'Bearer ' + token } });
  const directory = await coordinatorRead('/api/coordinators', session.token);
  assert.equal(directory.status, 200);
  assert.deepEqual((await directory.json()).items, [{ id:coopId, name:'HTX mô phỏng' }]);
  const assignmentPath = `/api/bookings/${original.booking.id}/coordinator`;
  const beforeAssignment = await (await coordinatorRead(assignmentPath, session.token)).json();
  assert.equal(beforeAssignment.coordinatorId, null);
  assert.equal(beforeAssignment.canAssign, true);
  assert.equal((await coordinatorRead(assignmentPath, second.token)).status, 404);
  assert.equal((await post(booking.url, `/api/bookings/${original.booking.id}/coordinator`, { coordinatorId: coopId }, session.token)).status, 200);
  const scopedRead = (path, token) => fetch(booking.url + path, { headers: { Authorization: 'Bearer ' + token } });
  const delegated = await scopedRead('/api/dispatch/bookings', coopSession.token);
  assert.equal(delegated.status, 200);
  assert.deepEqual((await delegated.json()).items.map((item) => item.id), [original.booking.id]);
  assert.equal((await scopedRead('/api/dispatch/bookings', session.token)).status, 403);
  const grouped = await post(booking.url, '/api/packages', { bookingIds: [original.booking.id] }, coopSession.token);
  assert.equal(grouped.status, 201);
  assert.equal((await (await coordinatorRead(assignmentPath, session.token)).json()).canAssign, false);
  const packageId = (await grouped.json()).package.id;
  const createRole = async (label, role) => {
    const idInput = syntheticIdentity(label, { prefix: 'srv', domain: 'example.com', password: input.password });
    const created = await createVerifiedSession(booking.url, {
      ...idInput,
      email: `synthetic-${label}@example.com`,
      name: `Synthetic ${label}`,
      pool,
      roles: [role],
      webhook,
    });
    return { id: created.id, token: created.token };
  };
  const provider = await createRole('provider', 'provider');
  const operator = await createRole('operator', 'operator');
  const rolePost=await post(booking.url,'/api/role-requests',{role:'operator'},second.token);
  assert.equal(rolePost.status,201);
  const roleRequest=(await rolePost.json()).request;
  assert.equal((await scopedRead('/api/admin/role-requests',second.token)).status,403);
  const roleAdmin=await createRole('role-admin','admin');
  const roleQueue=await scopedRead('/api/admin/role-requests?limit=20&offset=0',roleAdmin.token);
  assert.equal(roleQueue.status,200);assert.ok((await roleQueue.json()).items.some(r=>r.id===roleRequest.id&&r.canDecide));
  const roleDecision=await post(booking.url,`/api/admin/role-requests/${roleRequest.id}/approve`,{},roleAdmin.token);
  assert.equal(roleDecision.status,200);
  assert.equal((await roleDecision.json()).request.status,'APPROVED');
  const refreshed=await scopedRead('/api/me',second.token);
  assert.ok((await refreshed.json()).user.roles.includes('operator'));
  const granted=await pool.query("SELECT granted_by FROM account.user_roles WHERE user_id=$1 AND role='operator'",[second.user.id]);
  assert.equal(granted.rows[0].granted_by,roleAdmin.id);
  await pool.query("DELETE FROM account.user_roles WHERE user_id=$1 AND role='admin'",[roleAdmin.id]);
  const jobWindowStart = windowBase;
  const jobWindowEnd = new Date(windowBase.getTime() + 4 * 60 * 60 * 1000);
  const jobInput = {
    title: 'Synthetic shift',
    locality: 'Synthetic',
    capacity: 1,
    startAt: jobWindowStart.toISOString(),
    endAt: jobWindowEnd.toISOString(),
    wageType: 'PER_SHIFT',
    wageAmountVnd: 500000,
    shiftHours: 4,
    machineType: 'harvester',
    taskSummary: 'Synthetic harvest task for 1 ha',
    payDueAt: new Date(jobWindowEnd.getTime() + 24 * 60 * 60 * 1000).toISOString(),
    lodgingResponsibility: 'Provider covers lodging',
    travelResponsibility: 'Provider covers travel',
    experienceRequirement: 'Prior harvester operation experience',
  };
  const job = await post(booking.url, '/api/jobs', jobInput, provider.token);
  assert.equal(job.status, 201);
  const jobId = (await job.json()).job.id;
  const application = await post(booking.url, `/api/jobs/${jobId}/applications`, {}, operator.token);
  const applicationId = (await application.json()).application.id;
  const offer = await post(booking.url, `/api/applications/${applicationId}/offers`, {}, provider.token);
  const offerId = (await offer.json()).offer.id;
  assert.equal((await post(booking.url, `/api/offers/${offerId}/accept`, {}, operator.token)).status, 200);
  const acceptedOperators = await scopedRead('/api/dispatch/operators', provider.token);
  assert.equal(acceptedOperators.status, 200);
  assert.equal((await acceptedOperators.json()).items[0].id, operator.id);
  assert.deepEqual((await (await scopedRead('/api/dispatch/bookings', coopSession.token)).json()).items, []);
  const machine = await post(booking.url, '/api/machines', { name: 'Synthetic harvester', type: 'harvester' }, provider.token);
  const machineId = (await machine.json()).machine.id;
  assert.equal((await post(booking.url, `/api/packages/${packageId}/claim`, { machineId, operatorId: operator.id }, provider.token)).status, 200);
  const postponePath = `/api/packages/${packageId}/postponement`;
  const postponement = await scopedRead(postponePath, session.token);
  assert.equal(postponement.status, 200);
  assert.equal((await postponement.json()).latest, null);
  assert.equal((await scopedRead(postponePath, second.token)).status, 404);
  assert.equal((await fetch(booking.url + postponePath)).status, 401);
  assert.deepEqual(await (await scopedRead(`/api/bookings/${original.booking.id}/postponement`, session.token)).json(), {packageId});
  assert.equal((await scopedRead(`/api/bookings/${original.booking.id}/postponement`, second.token)).status, 404);
  const newStartAt = new Date(windowBase.getTime() + 60 * 60 * 1000).toISOString();
  const proposed = await post(booking.url, postponePath, {startAt:newStartAt,endAt:request.endAt,reason:'Synthetic weather postponement'}, coopSession.token);
  assert.equal(proposed.status, 201);
  const proposal = await proposed.json();
  assert.equal(proposal.latest.version, 1);
  assert.equal(proposal.latest.consentedCount, 0);
  assert.equal(proposal.package.startAt, windowBase.toISOString());
  const proxy = await post(booking.url, postponePath+'/1/consent', {}, coopSession.token);
  assert.equal(proxy.status, 403);
  assert.equal((await post(booking.url, postponePath+'/1/consent', {}, session.token)).status, 200);
  assert.equal((await (await scopedRead(postponePath, session.token)).json()).package.startAt, windowBase.toISOString());
  const rescheduled = await post(booking.url, postponePath+'/1/consent', {}, provider.token);
  assert.equal(rescheduled.status, 200);
  const actualSchedule = await rescheduled.json();
  assert.equal(actualSchedule.package.startAt, newStartAt);
  assert.ok(actualSchedule.latest.appliedAt);
  assert.equal((await pool.query('SELECT start_at FROM dispatch.bookings WHERE id=$1',[original.booking.id])).rows[0].start_at.toISOString(), windowBase.toISOString());
  assert.equal((await post(booking.url, postponePath+'/1/consent', {}, provider.token)).status, 200);
  const readAs = (path, token) => fetch(booking.url + path, { headers: { Authorization: `Bearer ${token}` } });
  const pendingShift = await readAs('/api/shift-packages', operator.token);
  assert.equal(pendingShift.status, 200);
  const pendingPackages = (await pendingShift.json()).packages;
  assert.equal(pendingPackages[0].id, packageId);
  assert.equal(pendingPackages[0].ready, false);
  assert.equal((await readAs('/api/shift-packages', provider.token)).status, 403);
  assert.equal((await readAs('/api/shift-packages?limit=101', operator.token)).status, 400);
  const outsider = await createRole('outside-operator', 'operator');
  assert.deepEqual((await (await readAs('/api/shift-packages', outsider.token)).json()).packages, []);
  assert.equal((await post(booking.url, `/api/bookings/${original.booking.id}/readiness`, { drained: true, mature: true, intakeReady: true }, session.token)).status, 200);
  const readyPackage = (await (await readAs('/api/shift-packages', operator.token)).json()).packages[0];
  assert.equal(readyPackage.ready, true);
  assert.equal(readyPackage.inspected, false);
  assert.equal((await post(booking.url, `/api/bookings/${original.booking.id}/inspections`, { result: 'PASSED' }, coopSession.token)).status, 201);
  assert.equal((await (await readAs('/api/shift-packages', operator.token)).json()).packages[0].inspected, true);
  const started = await post(booking.url, `/api/packages/${packageId}/shifts/start`, {}, operator.token);
  assert.equal(started.status, 201);
  const shiftId = (await started.json()).shift.id;
  const latePostponement = await post(booking.url, postponePath, {startAt:new Date(windowBase.getTime() + 2 * 60 * 60 * 1000).toISOString(),endAt:request.endAt,reason:'Synthetic after start'}, provider.token);
  assert.equal(latePostponement.status, 409);
  assert.equal((await latePostponement.json()).error.code, 'SHIFT_ACTIVE');
  assert.equal((await (await readAs(`/api/bookings/${original.booking.id}/acceptance`, provider.token)).json()).permissions.canPropose, false);
  assert.equal((await (await readAs(`/api/shifts/${shiftId}`, operator.token)).json()).shift.canOperate, true);
  assert.equal((await (await readAs(`/api/shifts/${shiftId}`, provider.token)).json()).shift.canOperate, false);
  assert.deepEqual((await (await readAs('/api/shift-packages', operator.token)).json()).packages, []);
  assert.equal((await post(booking.url, `/api/shifts/${shiftId}/pause`, { reason: 'Synthetic rain' }, operator.token)).status, 200);
  assert.equal((await post(booking.url, `/api/shifts/${shiftId}/resume`, {}, operator.token)).status, 200);
  assert.equal((await post(booking.url, `/api/shifts/${shiftId}/complete`, { areaM2: 12000 }, operator.token)).status, 200);
  const acceptanceReadPath = `/api/bookings/${original.booking.id}/acceptance`;
  assert.deepEqual((await (await readAs(acceptanceReadPath, provider.token)).json()).permissions, {party:'provider',canPropose:true,blockedByDispute:false});
  assert.equal((await (await readAs(acceptanceReadPath, session.token)).json()).permissions.party, 'owner');
  assert.equal((await (await readAs(acceptanceReadPath, coopSession.token)).json()).permissions.party, null);
  const acceptancePath = `/api/bookings/${original.booking.id}/acceptance`;
  assert.equal((await post(booking.url, acceptancePath, { areaM2: 12000, totalVnd: original.booking.totalVnd }, provider.token)).status, 201);
  assert.equal((await post(booking.url, `${acceptancePath}/1/consent`, {}, coopSession.token)).status, 404);
  assert.equal((await post(booking.url, `${acceptancePath}/1/consent`, {}, session.token)).status, 200);
  assert.equal((await post(booking.url, `${acceptancePath}/1/consent`, {}, provider.token)).status, 200);
  const reported = await post(booking.url, `/api/bookings/${original.booking.id}/payments`, { amountVnd: original.booking.totalVnd, reference: 'SYNTHETIC-HTTP-TRANSFER' }, session.token);
  assert.equal(reported.status, 201);
  const claim = await reported.json();
  assert.equal(claim.payment.status, 'REPORTED');
  assert.equal(claim.summary.outstandingVnd, original.booking.totalVnd);
  const confirmed = await post(booking.url, `/api/payments/${claim.payment.id}/confirm`, {}, provider.token);
  assert.equal(confirmed.status, 200);
  assert.equal((await confirmed.json()).summary.outstandingVnd, '0');
  assert.equal((await (await readAs(acceptanceReadPath, provider.token)).json()).permissions.canPropose, false);
  const opened = await post(booking.url, `/api/bookings/${original.booking.id}/disputes`, { reason: 'QUALITY', details: 'Synthetic quality claim' }, session.token);
  assert.equal(opened.status, 201);
  const disputeId = (await opened.json()).dispute.id;
  assert.equal((await (await readAs(acceptanceReadPath, provider.token)).json()).permissions.blockedByDispute, true);
  assert.equal((await post(booking.url, `/api/disputes/${disputeId}/responses`, { text: 'Synthetic provider response' }, provider.token)).status, 201);
  const frozen = await post(booking.url, `${acceptancePath}/1/consent`, {}, session.token);
  assert.equal(frozen.status, 409);
  assert.equal((await frozen.json()).error.code, 'DISPUTE_OPEN');
  const mediator = await createRole('mediator', 'admin');
  const reviewQueue = await readAs('/api/dispute-review', mediator.token);
  assert.equal(reviewQueue.status, 200);
  assert.equal((await readAs('/api/dispute-review?limit=101', mediator.token)).status, 400);
  assert.ok((await reviewQueue.json()).items.some(item => item.id===disputeId));
  assert.equal((await readAs(`/api/disputes/${disputeId}`, mediator.token)).status, 200);
  assert.equal((await readAs(`/api/disputes/${disputeId}/proposals`, mediator.token)).status, 200);
  const candidates = await readAs(`/api/dispute-review/${disputeId}/mediators`, mediator.token);
  assert.equal(candidates.status, 200);
  assert.equal((await readAs(`/api/dispute-review/${disputeId}/mediators?offset=10001`, mediator.token)).status, 400);
  assert.deepEqual((await candidates.json()).items.map(item=>item.id), [mediator.id]);
  assert.equal((await readAs('/api/dispute-review', provider.token)).status, 403);
  await pool.query("INSERT INTO account.user_roles(user_id,role) VALUES($1,'admin')", [coopId]);
  const involvedAuth = await (await post(booking.url, '/api/auth/login', {email:'synthetic-coop@example.com',password:input.password})).json();
  assert.ok(!(await (await readAs('/api/dispute-review', involvedAuth.token)).json()).items.some(item=>item.id===disputeId));
  assert.equal((await readAs(`/api/disputes/${disputeId}`, involvedAuth.token)).status, 404);
  assert.equal((await readAs(`/api/dispute-review/${disputeId}/mediators`, involvedAuth.token)).status, 404);
  const evidencePath=`/api/disputes/${disputeId}/evidence`;
  // Synthetic 1x1 RGBA PNG, generated with zlib and checked chunk CRCs.
  const image=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==','base64');
  const taggedImage=text=>{
    const payload=Buffer.from('tEXt'+'Synthetic\0'+text),chunk=Buffer.alloc(payload.length+8);
    chunk.writeUInt32BE(payload.length-4);payload.copy(chunk,4);chunk.writeUInt32BE(crc32(payload),payload.length+4);
    return Buffer.concat([image.subarray(0,-12),chunk,image.subarray(-12)]);
  };
  const upload=(token,bytes=image,type='image/png')=>fetch(booking.url+evidencePath,{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':type},body:bytes});
  assert.equal((await upload(second.token)).status,404);
  assert.equal((await readAs(evidencePath,mediator.token)).status,404);
  const uploaded=await upload(session.token);assert.equal(uploaded.status,201);
  const evidence=(await uploaded.json()).evidence;
  assert.equal(evidence.status,'UPLOADED');assert.equal(evidence.byteSize,image.length);
  assert.ok(!JSON.stringify(evidence).includes('objectKey'));
  assert.equal(objects.size,1);
  const replay=await upload(session.token);assert.equal(replay.status,200);assert.equal((await replay.json()).evidence.id,evidence.id);
  assert.equal(objects.size,1);
  failStorage=true;
  const failedUpload=await upload(provider.token);assert.equal(failedUpload.status,503);assert.equal((await failedUpload.json()).error.code,'STORAGE_UNAVAILABLE');
  failStorage=false;
  assert.equal((await pool.query("SELECT count(*)::int n FROM dispatch.evidence WHERE dispute_id=$1 AND status='FAILED'",[disputeId])).rows[0].n,1);
  const retryUpload=await upload(provider.token);assert.equal(retryUpload.status,201);
  const retryEvidence=(await retryUpload.json()).evidence;
  await assert.rejects(pool.query("UPDATE dispatch.evidence SET object_key='forged' WHERE id=$1",[evidence.id]),e=>e.code==='23001');
  await assert.rejects(pool.query('DELETE FROM dispatch.evidence WHERE id=$1',[evidence.id]),e=>e.code==='23001');
  assert.deepEqual((await (await readAs(evidencePath,provider.token)).json()).items.map(e=>e.id).sort(),[evidence.id,retryEvidence.id].sort());
  assert.equal((await readAs(evidencePath+'?limit=101',provider.token)).status,400);
  assert.equal((await upload(session.token,Buffer.alloc(5242881),'image/png')).status,413);
  assert.equal((await upload(session.token,Buffer.from('<html>'),'image/png')).status,400);
  assert.equal((await upload(session.token,image,'image/svg+xml')).status,415);
  assert.equal((await readAs(`/api/evidence/${evidence.id}/content`,second.token)).status,404);
  const originalImage=await readAs(`/api/evidence/${evidence.id}/content`,provider.token);
  assert.equal(originalImage.status,200);assert.deepEqual(Buffer.from(await originalImage.arrayBuffer()),image);
  const key=[...objects.keys()].find(key=>key.includes(evidence.id)),saved=objects.get(key);
  objects.set(key,{...saved,bytes:Buffer.from('Synthetic corrupt object')});
  assert.equal((await readAs(`/api/evidence/${evidence.id}/content`,provider.token)).status,503);
  objects.set(key,saved);
  const thumbnail=await readAs(`/api/evidence/${evidence.id}/thumbnail`,provider.token);
  assert.equal(thumbnail.status,404);assert.equal((await thumbnail.json()).error.code,'THUMBNAIL_PENDING');
  const generated=await processor.makeThumbnail(image,key);
  assert.deepEqual(await evidenceStore.putThumbnail(key,generated.bytes),{created:true});
  assert.deepEqual(await evidenceStore.putThumbnail(key,generated.bytes),{created:false});

  const readyThumbnail=await readAs(`/api/evidence/${evidence.id}/thumbnail`,provider.token);
  assert.equal(readyThumbnail.status,200);assert.equal(readyThumbnail.headers.get('content-type'),'image/jpeg');
  assert.deepEqual(Buffer.from(await readyThumbnail.arrayBuffer()),generated.bytes);
  assert.equal((await post(booking.url, `/api/disputes/${disputeId}/escalate`, { reason: 'Synthetic escalation to admin' }, mediator.token)).status, 200);
  assert.equal((await post(booking.url, `/api/disputes/${disputeId}/mediator`, { mediatorId: mediator.id }, mediator.token)).status, 200);
  assert.equal((await readAs(`/api/evidence/${evidence.id}/content`,mediator.token)).status,200);
  assert.equal((await upload(mediator.token)).status,403);
  const noStorage=await listen(createApp({pool,accountServiceUrl:account.url,internalServiceToken:secret}));
  const unavailable=await fetch(noStorage.url+evidencePath,{method:'POST',headers:{Authorization:'Bearer '+session.token,'Content-Type':'image/png'},body:image});
  assert.equal(unavailable.status,503);assert.equal((await unavailable.json()).error.code,'STORAGE_UNAVAILABLE');
  assert.equal((await post(booking.url, `/api/disputes/${disputeId}/proposals`, { text: 'Synthetic mutually accepted remedy, no money executed' }, mediator.token)).status, 201);
  assert.equal((await post(booking.url, `/api/disputes/${disputeId}/proposals/1/consent`, {}, session.token)).status, 200);
  let releaseUpload,enteredUpload;
  const entered=new Promise(resolve=>{enteredUpload=resolve;});
  const held=new Promise(resolve=>{releaseUpload=resolve;});
  holdUpload=()=>{enteredUpload();return held;};
  const closingUpload=upload(session.token,taggedImage('case-close-race'));
  await entered;
  const resolution = await post(booking.url, `/api/disputes/${disputeId}/proposals/1/consent`, {}, provider.token);
  releaseUpload();holdUpload=null;
  assert.equal(resolution.status, 200);
  assert.equal((await resolution.json()).dispute.status, 'RESOLVED');
  assert.equal((await closingUpload).status,409);
  assert.equal(objects.size,3);
  assert.equal((await upload(session.token)).status,409);
  assert.equal((await readAs(`/api/evidence/${evidence.id}/content`,session.token)).status,200);
  const capCase=await post(booking.url,`/api/bookings/${original.booking.id}/disputes`,{reason:'OTHER',details:'Synthetic storage concurrency cap'},session.token);
  assert.equal(capCase.status,201);const capId=(await capCase.json()).dispute.id;
  const capUpload=n=>fetch(booking.url+`/api/disputes/${capId}/evidence`,{method:'POST',headers:{Authorization:'Bearer '+session.token,'Content-Type':'image/png'},body:taggedImage('cap-'+n)});
  const filled=await Promise.all(Array.from({length:9},(_,n)=>capUpload(n)));
  assert.ok(filled.every(r=>r.status===201));
  const capRace=await Promise.all([capUpload(9),capUpload(10)]);
  assert.deepEqual(capRace.map(r=>r.status).sort(),[201,409]);
  assert.equal((await capRace.find(r=>r.status===409).json()).error.code,'EVIDENCE_LIMIT');
  assert.equal((await pool.query("SELECT count(*)::int n FROM dispatch.evidence WHERE dispute_id=$1 AND status='UPLOADED'",[capId])).rows[0].n,10);
  const activity = await readAs('/api/activity?limit=100', session.token);
  assert.equal(activity.status, 200);
  const feed = (await activity.json()).items;
  assert.ok(feed.some(item=>item.type==='booking.BOOKING_REQUESTED' && item.href===`#booking/${original.booking.id}`));
  assert.ok(feed.some(item=>item.type==='remedy.RESOLVED' && item.href===`#dispute/${disputeId}`));
  assert.deepEqual((await (await readAs('/api/activity', second.token)).json()).items, []);
  assert.equal((await fetch(booking.url+'/api/activity')).status, 401);
  assert.ok(!(await (await readAs('/api/dispute-review', mediator.token)).json()).items.some(item=>item.id===disputeId));
  assert.equal((await post(booking.url, `/api/packages/${packageId}/cancel`, { reason: 'Cannot erase work' }, coopSession.token)).status, 409);
  assert.equal((await pool.query('SELECT count(*)::int n FROM dispatch.allocations WHERE package_id=$1 AND released_at IS NULL', [packageId])).rows[0].n, 2);
  assert.equal((await post(booking.url, '/api/packages', { bookingIds: [original.booking.id] }, session.token)).status, 403);
  await new Promise((resolve) => { account.server.close(resolve); account.server.closeAllConnections(); });
  const bookingsBeforeOutageAttempt = Number((await pool.query('SELECT count(*)::integer AS n FROM dispatch.bookings')).rows[0].n);
  const failedBooking = await createOrder(session.token, {
    requestId: 'cl08-outage-booking-001',
    idempotencyKey: 'cl08-outage-booking-key-001',
  });
  assert.equal(failedBooking.status, 503);
  assert.deepEqual(await failedBooking.json(), { error: { code: 'IDENTITY_UNAVAILABLE' } });
  const bookingsAfterOutageAttempt = Number((await pool.query('SELECT count(*)::integer AS n FROM dispatch.bookings')).rows[0].n);
  assert.equal(bookingsAfterOutageAttempt, bookingsBeforeOutageAttempt);
  const failedField = await post(booking.url, '/api/fields', { name: 'Không lưu', locality: 'Demo', areaM2: 1000 }, session.token);
  assert.equal(failedField.status, 503);
  assert.equal((await pool.query('SELECT count(*)::integer AS n FROM dispatch.fields')).rows[0].n, 1);
});
