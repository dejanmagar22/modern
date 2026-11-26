const test = require('node:test');
const assert = require('node:assert/strict');
const { Duplex } = require('node:stream');

const {
  server,
  showcase,
  cleanRx,
  cleanCustomer,
  cleanPower,
  cleanAxis,
  customerCode,
  csvCell,
  parseId,
  hashPassword,
  verifyPassword,
  runIdempotent
} = require('../server.js');

test('cleanPower and cleanAxis validations', () => {
  // Power steps of 0.25 within -20 to 20
  assert.equal(cleanPower(-1.25, 'SPH', -20, 20, 0.25), -1.25);
  assert.equal(cleanPower(0, 'SPH', -20, 20, 0.25), 0);
  assert.equal(cleanPower(null, 'SPH', -20, 20, 0.25), null);

  assert.throws(() => cleanPower(-21, 'SPH', -20, 20, 0.25), /between -20 and 20/);
  assert.throws(() => cleanPower(20.5, 'SPH', -20, 20, 0.25), /between -20 and 20/);
  assert.throws(() => cleanPower(1.15, 'SPH', -20, 20, 0.25), /in 0.25 steps/);

  // Axis requires CYL and must be 1-180
  assert.equal(cleanAxis(90, -1.0, 'OD'), 90);
  assert.equal(cleanAxis(null, null, 'OD'), null);
  assert.throws(() => cleanAxis(null, -1.0, 'OD'), /axis is required when cylinder is set/);
  assert.throws(() => cleanAxis(181, -1.0, 'OD'), /whole number 1–180/);
  assert.throws(() => cleanAxis(0, -1.0, 'OD'), /whole number 1–180/);
});

test('cleanCustomer validates patient data', () => {
  const valid = cleanCustomer({
    name: '  Sita Sharma  ',
    mobile: '+977 9801234567',
    age: '28',
    gender: 'f',
    email: 'sita@example.com',
    address: 'Kathmandu'
  });
  assert.equal(valid.name, 'Sita Sharma');
  assert.equal(valid.gender, 'F');
  assert.equal(valid.age, 28);
  assert.equal(valid.mobile, '+977 9801234567');

  assert.throws(() => cleanCustomer({ name: '', mobile: '9801234567' }), /Name is required/);
  assert.throws(() => cleanCustomer({ name: 'Hari', mobile: '123' }), /valid mobile number/);
  assert.throws(() => cleanCustomer({ name: 'Hari', mobile: '9801234567', age: 150 }), /Age must be 0–120/);
});

test('cleanRx validates complete prescription fields', () => {
  const rx = cleanRx({
    visit_date: '2026-10-31',
    doctor: 'Dr. Thapa',
    od_sph: '-2.50',
    od_cyl: '-0.75',
    od_axis: '180',
    od_add: '1.25',
    od_va: '6/6',
    os_sph: '0.00',
    os_cyl: '',
    os_axis: '',
    os_add: '',
    os_va: '6/6',
    pd: '63.0',
    notes: 'Anti-reflective coating'
  });

  assert.equal(rx.visit_date, '2026-10-31');
  assert.equal(rx.od_sph, -2.5);
  assert.equal(rx.od_cyl, -0.75);
  assert.equal(rx.od_axis, 180);
  assert.equal(rx.os_sph, 0);
  assert.equal(rx.os_cyl, null);
  assert.equal(rx.os_axis, null);
  assert.equal(rx.pd, 63);

  assert.throws(() => cleanRx({ visit_date: 'invalid-date' }), /Visit date is required/);
});

test('csvCell prevents spreadsheet formula injection while preserving numbers', () => {
  // String starting with = + - @ \t \r gets prepended with '
  assert.equal(csvCell('=HYPERLINK("http://evil.com")'), `"'=HYPERLINK(""http://evil.com"")"`);
  assert.equal(csvCell('@ALERT'), `'@ALERT`);
  assert.equal(csvCell('@SUM(1,2)'), `"'@SUM(1,2)"`);
  assert.equal(csvCell('+CMD'), `'+CMD`);
  assert.equal(csvCell('-CMD'), `'-CMD`);

  // Real numbers (like negative lens powers) are not prefixed with quote
  assert.equal(csvCell(-2.25), '-2.25');
  assert.equal(csvCell(0), '0');

  // Commas, quotes, newlines are correctly escaped
  assert.equal(csvCell('Hello, World'), '"Hello, World"');
  assert.equal(csvCell('Line1\r\nLine2'), '"Line1\r\nLine2"');
});

test('customerCode produces persistent year from created_at', () => {
  const code2025 = customerCode({ id: 5, created_at: '2025-04-12 10:00:00' });
  const code2026 = customerCode({ id: 5, created_at: '2026-08-20T08:30:00Z' });
  assert.equal(code2025, 'MO-2025-0005');
  assert.equal(code2026, 'MO-2026-0005');
});

test('parseId helper strictly validates positive integers', () => {
  assert.equal(parseId('12'), 12);
  assert.equal(parseId(45), 45);
  assert.throws(() => parseId('abc'), /Invalid ID/);
  assert.throws(() => parseId('-5'), /Invalid ID/);
  assert.throws(() => parseId('3.14'), /Invalid ID/);
});

test('password hashing and constant-time verification', () => {
  const hash = hashPassword('Secur3P@ssw0rd');
  assert.ok(hash.includes(':'));
  assert.ok(verifyPassword('Secur3P@ssw0rd', hash));
  assert.ok(!verifyPassword('WrongPass', hash));
  assert.ok(!verifyPassword('', hash));
  assert.ok(!verifyPassword('Secur3P@ssw0rd', 'malformed_hash'));
});

test('prescription sort comparator correctly orders dates across all permutations', () => {
  const base = [
    { id: 1, visit_date: '2026-10-01' },
    { id: 2, visit_date: '2024-01-01' },
    { id: 3, visit_date: '2025-03-03' },
    { id: 4, visit_date: '2023-02-02' }
  ];
  const perms = (a) => (a.length < 2 ? [a] : a.flatMap((x, i) => perms([...a.slice(0, i), ...a.slice(i + 1)]).map((p) => [x, ...p])));

  for (const p of perms(base)) {
    const sorted = [...p].sort((a, b) => String(b.visit_date || '').localeCompare(String(a.visit_date || '')) || (b.id - a.id));
    assert.equal(sorted[0].visit_date, '2026-10-01');
    assert.equal(sorted[1].visit_date, '2025-03-03');
    assert.equal(sorted[2].visit_date, '2024-01-01');
    assert.equal(sorted[3].visit_date, '2023-02-02');
  }
});

// Helper for sending in-process HTTP requests to the server instance
function executeRequest(reqRaw) {
  return new Promise((resolve) => {
    let responseData = '';
    let done = false;
    const finish = () => {
      if (!done) {
        done = true;
        resolve(responseData);
      }
    };

    const socket = new Duplex({
      read() {},
      write(chunk, _enc, cb) {
        responseData += chunk.toString();
        cb();
        if (responseData.includes('0\r\n\r\n') || (responseData.includes('\r\n\r\n') && responseData.includes('Content-Length:'))) {
          finish();
        }
      }
    });
    socket.remoteAddress = '127.0.0.1';
    socket.setTimeout = () => socket;
    socket.setNoDelay = () => socket;
    socket.setKeepAlive = () => socket;
    socket.destroySoon = () => socket.destroy();
    socket.on('finish', finish);
    socket.on('close', finish);

    server.emit('connection', socket);
    socket.push(reqRaw);

    setTimeout(finish, 600);
  });
}

test('HTTP server responds to /api/health with status ok', async () => {
  const raw = 'GET /api/health HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n';
  const res = await executeRequest(raw);
  assert.ok(res.includes('200 OK'));
  assert.ok(res.includes('"status":"ok"'));
});

test('HTTP server handles malformed Host header safely without crashing (C3)', async () => {
  const raw = 'GET /api/health HTTP/1.1\r\nHost: [\r\nConnection: close\r\n\r\n';
  const res = await executeRequest(raw);
  assert.ok(res.includes('200 OK'));
});

test('Protected API routes require authentication and reject unauthenticated requests', async () => {
  const raw = 'GET /api/customers HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n';
  const res = await executeRequest(raw);
  assert.ok(res.includes('401 Unauthorized'));
  assert.ok(res.includes('Unauthorized. Please sign in to staff portal.'));
});

test('Public showcase API returns featured frames', async () => {
  const raw = 'GET /api/showcase HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n';
  const res = await executeRequest(raw);
  assert.ok(res.includes('200 OK'));
  assert.ok(res.includes('"id":1'));
});

test('Showcase POST and PUT routes require owner authentication', async () => {
  const payload = JSON.stringify({ name: 'Hacked Frame', tag: 'FAKE', details: 'test' });
  const rawPut = `PUT /api/showcase/1 HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(payload)}\r\nConnection: close\r\n\r\n${payload}`;
  const resPut = await executeRequest(rawPut);
  assert.ok(resPut.includes('401 Unauthorized'));

  const rawPost = `POST /api/showcase HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(payload)}\r\nConnection: close\r\n\r\n${payload}`;
  const resPost = await executeRequest(rawPost);
  assert.ok(resPost.includes('401 Unauthorized'));
});

test('Showcase allows updating frame text while retaining existing image', async () => {
  const existing = await showcase.getFrame(1);
  assert.ok(existing);
  const origImage = existing.image_url;

  const updated = await showcase.updateFrame(1, {
    category: existing.category,
    tag: 'NEW TAG',
    name: 'Power Ranger Sunglass',
    details: 'Very good quality.',
    image_url: origImage
  });

  assert.equal(updated.name, 'Power Ranger Sunglass');
  assert.equal(updated.details, 'Very good quality.');
  assert.equal(updated.image_url, origImage);
});

test('runIdempotent deduplicates 5 concurrent requests with the same X-Idempotency-Key', async () => {
  let executions = 0;
  const req = { headers: { 'x-idempotency-key': 'idem-test-concurrent-001' } };
  const payload = { name: 'Aarav Shrestha', mobile: '9800001111' };

  const results = await Promise.all(
    Array.from({ length: 5 }, () =>
      runIdempotent(req, 1, 'create_customer', payload, async () => {
        executions += 1;
        await new Promise((r) => setTimeout(r, 40));
        return { status: 201, body: { id: 999, ...payload } };
      })
    )
  );

  assert.equal(executions, 1, 'Underlying DB insert must execute strictly once');
  for (const r of results) {
    assert.equal(r.status, 201);
    assert.equal(r.body.id, 999);
  }
  assert.equal(results.filter((r) => !r.replayed).length, 1);
  assert.equal(results.filter((r) => r.replayed).length, 4);
});

test('runIdempotent deduplicates rapid identical bursts while allowing family members on same mobile', async () => {
  let executions = 0;
  const noKeyReq = { headers: {} };
  const father = { name: 'Sunil Shakya', mobile: '9802070265' };
  const daughter = { name: 'Aayushi Shakya', mobile: '9802070265' };

  const [r1, r2, r3] = await Promise.all([
    runIdempotent(noKeyReq, 2, 'create_customer', father, async () => {
      executions += 1;
      await new Promise((r) => setTimeout(r, 25));
      return { status: 201, body: { id: 101, ...father } };
    }),
    runIdempotent(noKeyReq, 2, 'create_customer', father, async () => {
      executions += 1;
      return { status: 201, body: { id: 102, ...father } };
    }),
    runIdempotent(noKeyReq, 2, 'create_customer', daughter, async () => {
      executions += 1;
      return { status: 201, body: { id: 103, ...daughter } };
    })
  ]);

  assert.equal(executions, 2, 'Identical burst deduplicates while distinct family member succeeds');
  assert.equal(r1.body.id, r2.body.id);
  assert.notEqual(r1.body.id, r3.body.id);
});

test('runIdempotent evicts failed attempts so retries can succeed', async () => {
  let attempts = 0;
  const req = { headers: { 'x-idempotency-key': 'idem-test-retry-after-fail-001' } };
  const payload = { name: 'Retry Patient', mobile: '9800002222' };

  await assert.rejects(() =>
    runIdempotent(req, 3, 'create_customer', payload, async () => {
      attempts += 1;
      throw new Error('Transient DB error');
    }),
    /Transient DB error/
  );

  const ok = await runIdempotent(req, 3, 'create_customer', payload, async () => {
    attempts += 1;
    return { status: 201, body: { id: 505, ...payload } };
  });

  assert.equal(attempts, 2);
  assert.equal(ok.body.id, 505);
  assert.equal(ok.replayed, false);
});


