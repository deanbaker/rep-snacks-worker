// Drives the Worker through its default export, with an in-memory KV and a fake push service.
import { test, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import { createDecipheriv, createECDH, hkdfSync, timingSafeEqual } from "node:crypto";
import worker from "../src/index.js";

// Workers has this, Node doesn't.
crypto.subtle.timingSafeEqual ??= (a, b) => timingSafeEqual(new Uint8Array(a), new Uint8Array(b));

const b64 = (buf) => Buffer.from(buf).toString("base64url");
const MIN = 60_000;
const ORIGIN = "https://dean-baker.com";
const at = (iso) => Date.parse(iso);

const vapid = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
const vapidEnv = {
  VAPID_PUBLIC_KEY: b64(await crypto.subtle.exportKey("raw", vapid.publicKey)),
  VAPID_PRIVATE_JWK: JSON.stringify(await crypto.subtle.exportKey("jwk", vapid.privateKey)),
};

function makeDevice(id) {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const auth = crypto.getRandomValues(new Uint8Array(16));
  const endpoint = `https://web.push.apple.com/${id}`;
  return { endpoint, ecdh, auth, subscription: { endpoint, keys: { p256dh: b64(ecdh.getPublicKey()), auth: b64(auth) } } };
}
const phone = makeDevice("phone");
const tablet = makeDevice("tablet");

// The browser's side of RFC 8291, so the tests read what the device would show.
function decrypt(device, body) {
  const buf = Buffer.from(body);
  const salt = buf.subarray(0, 16);
  const asPublic = buf.subarray(21, 21 + buf[20]);
  const data = buf.subarray(21 + buf[20]);
  const hkdf = (s, ikm, info, n) => Buffer.from(hkdfSync("sha256", ikm, s, info, n));
  const info = Buffer.concat([Buffer.from("WebPush: info\0"), device.ecdh.getPublicKey(), asPublic]);
  const ikm = hkdf(device.auth, device.ecdh.computeSecret(asPublic), info, 32);
  const decipher = createDecipheriv("aes-128-gcm",
    hkdf(salt, ikm, "Content-Encoding: aes128gcm\0", 16), hkdf(salt, ikm, "Content-Encoding: nonce\0", 12));
  decipher.setAuthTag(data.subarray(-16));
  const plain = Buffer.concat([decipher.update(data.subarray(0, -16)), decipher.final()]);
  return JSON.parse(plain.subarray(0, -1)); // drop the 0x02 delimiter
}

let env, store, puts, pushes, respond;

beforeEach(() => {
  mock.timers.reset();
  mock.method(console, "log", () => {});
  store = new Map();
  puts = 0;
  pushes = []; // { device, body, ttl } for every attempt, whatever the outcome
  respond = () => 201; // returns a status, or throws for a network failure
  env = {
    ...vapidEnv,
    VAPID_SUBJECT: "https://dean-baker.com/workouts/",
    APP_URL: "https://dean-baker.com/workouts/",
    ALLOWED_ORIGINS: `${ORIGIN},http://localhost:4000`,
    ENROL_CODE: "letmein",
    SUBS: {
      get: async (k) => JSON.parse(store.get(k) ?? "null"),
      put: async (k, v) => { puts++; store.set(k, v); },
      delete: async (k) => { store.delete(k); },
      list: async ({ prefix }) => ({ keys: [...store.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true }),
    },
  };
  mock.method(globalThis, "fetch", async (url, init) => {
    const device = [phone, tablet].find((d) => d.endpoint === url);
    assert.ok(device, `unexpected fetch to ${url}`);
    pushes.push({ device, ttl: Number(init.headers.TTL), body: decrypt(device, init.body).body });
    return new Response(null, { status: await respond(device) });
  });
});

const setClock = (ms) => { mock.timers.reset(); mock.timers.enable({ apis: ["Date"], now: ms }); };

async function cron(iso) {
  setClock(at(iso));
  let done;
  await worker.scheduled({ scheduledTime: at(iso) }, env, { waitUntil: (p) => { done = p; } });
  await done;
}

// Every 5 minutes from `from` to `to`, inclusive.
async function cronRange(from, to) {
  for (let t = at(from); t <= at(to); t += 5 * MIN) await cron(new Date(t).toISOString());
}

const call = (method, path, body, headers = { Origin: ORIGIN }) =>
  worker.fetch(new Request("https://worker.test" + path, { method, headers, body: body && JSON.stringify(body) }), env);

const subBody = (extra = {}, device = phone) => ({
  subscription: device.subscription,
  prefs: { tz: "UTC", startHour: 9, endHour: 17, days: [1, 2, 3, 4, 5] },
  next: { name: "Squats", detail: "3 x 10" },
  lastDoneAt: null,
  ...extra,
});

async function sync(extra, device) {
  const res = await call("PUT", "/api/sub", subBody(extra, device));
  assert.equal(res.status, 200, await res.clone().text());
}

async function enrol(extra, device) {
  await sync({ enrolCode: "letmein", ...extra }, device);
  pushes = [];
  puts = 0;
}

async function snoozeAt(iso, minutes = 10) {
  setClock(at(iso));
  assert.equal((await call("POST", "/api/snooze", { endpoint: phone.endpoint, minutes })).status, 200);
  puts = 0;
}

const record = () => JSON.parse([...store.values()][0]);
const failFirst = (n, status = 500) => { let i = 0; respond = () => (i++ < n ? status : 201); };

// 2026-06-10 is a Wednesday.

test("hourly: one push at :15 in working hours, with no KV write", async () => {
  await enrol();
  await cronRange("2026-06-10T10:00:00Z", "2026-06-10T10:55:00Z");
  assert.deepEqual(pushes.map((p) => [p.body, p.ttl]), [["Squats · 3 x 10", 900]]);
  assert.equal(puts, 0);
});

test("hourly: due only at :15 to :19, in hours, on chosen days", async () => {
  await enrol();
  for (const [iso, want] of [
    ["2026-06-10T10:14:00Z", 0], ["2026-06-10T10:15:00Z", 1], ["2026-06-10T10:19:00Z", 1], ["2026-06-10T10:20:00Z", 0],
    ["2026-06-10T08:15:00Z", 0], ["2026-06-10T09:15:00Z", 1], ["2026-06-10T16:15:00Z", 1], ["2026-06-10T17:15:00Z", 0],
    ["2026-06-13T10:15:00Z", 0], // Saturday
  ]) {
    pushes = [];
    await cron(iso);
    assert.equal(pushes.length, want, iso);
  }
});

test("hourly: uses the device's timezone, including half-hour offsets", async () => {
  await enrol({ prefs: { tz: "Asia/Kolkata", startHour: 9, endHour: 17, days: [1, 2, 3, 4, 5] } }); // UTC+5:30
  await cronRange("2026-06-10T03:00:00Z", "2026-06-10T04:40:00Z"); // 08:30 to 10:10 local
  assert.equal(pushes.length, 1); // 09:15 local
  await cron("2026-06-14T20:45:00Z"); // Monday 02:15 local
  assert.equal(pushes.length, 1);
  await cron("2026-06-15T04:45:00Z"); // Monday 10:15 local
  assert.equal(pushes.length, 2);
});

test("hourly: no nag within 30 minutes of finishing one", async () => {
  await enrol({ lastDoneAt: at("2026-06-10T09:50:00Z") });
  await cron("2026-06-10T10:15:00Z");
  assert.equal(pushes.length, 0);
  await sync({ lastDoneAt: at("2026-06-10T09:40:00Z") });
  await cron("2026-06-10T10:15:00Z");
  assert.equal(pushes.length, 1);
});

for (const [name, fail] of [["500", () => 500], ["429", () => 429], ["a network error", () => { throw new TypeError("network"); }]]) {
  test(`retry: ${name} at :15 is retried at :20, then sent only once`, async () => {
    await enrol();
    let n = 0;
    respond = () => (n++ ? 201 : fail());
    await cronRange("2026-06-10T10:15:00Z", "2026-06-10T11:10:00Z");
    assert.deepEqual(pushes.map((p) => p.ttl), [900, 600]); // the push service drops it at :30 too
    assert.equal(puts, 1);
    await cron("2026-06-10T11:15:00Z");
    assert.equal(pushes.length, 3); // next hour is unaffected
  });
}

test("retry: gives up before :30, and starts again the next hour", async () => {
  await enrol();
  respond = () => 503;
  await cronRange("2026-06-10T10:15:00Z", "2026-06-10T11:10:00Z");
  assert.deepEqual(pushes.map((p) => p.ttl), [900, 600, 300]);
  respond = () => 201;
  await cronRange("2026-06-10T11:15:00Z", "2026-06-10T11:55:00Z");
  assert.equal(pushes.length, 4);
});

test("retry: other 4xx isn't retried and keeps the record", async () => {
  await enrol();
  respond = () => 403;
  await cronRange("2026-06-10T10:15:00Z", "2026-06-10T10:55:00Z");
  assert.equal(pushes.length, 1);
  assert.equal(store.size, 1);
});

for (const status of [404, 410]) {
  test(`${status} deletes the record`, async () => {
    await enrol();
    respond = () => status;
    await cronRange("2026-06-10T10:15:00Z", "2026-06-10T10:25:00Z");
    assert.equal(pushes.length, 1);
    assert.equal(store.size, 0);
  });
}

test("retry: cancelled by finishing one, by clearSnooze and by a new snooze, but not by a plain sync", async () => {
  const pushesAfter = async (change) => {
    store.clear();
    respond = () => 201;
    await enrol();
    respond = () => 500;
    await cron("2026-06-10T10:15:00Z");
    respond = () => 201;
    pushes = [];
    setClock(at("2026-06-10T10:17:00Z"));
    await change();
    await cron("2026-06-10T10:20:00Z");
    return pushes.length;
  };
  assert.equal(await pushesAfter(() => sync({ lastDoneAt: at("2026-06-10T10:17:00Z") })), 0);
  assert.equal(await pushesAfter(() => sync({ clearSnooze: true })), 0);
  assert.equal(await pushesAfter(() => snoozeAt("2026-06-10T10:17:00Z")), 0);
  assert.equal(await pushesAfter(() => sync({ next: { name: "Plank" } })), 1);
  assert.equal(pushes[0].body, "Plank");
});

test("snooze: holds back the hourly reminder, sends once, needs no write", async () => {
  await enrol();
  await snoozeAt("2026-06-10T10:12:00Z"); // due 10:22, so the 10:25 run
  await cronRange("2026-06-10T10:15:00Z", "2026-06-10T10:20:00Z");
  assert.equal(pushes.length, 0);
  await cronRange("2026-06-10T10:25:00Z", "2026-06-10T11:10:00Z");
  assert.equal(pushes.length, 1);
  assert.equal(puts, 0);
  await cron("2026-06-10T11:15:00Z"); // hourly reminders carry on
  assert.equal(pushes.length, 2);
});

test("snooze: retried after a failure, then sent only once", async () => {
  await enrol();
  await snoozeAt("2026-06-10T10:30:00Z");
  failFirst(1);
  await cronRange("2026-06-10T10:35:00Z", "2026-06-10T11:10:00Z");
  assert.equal(pushes.length, 2);
});

test("snooze: gives up after 15 minutes, then hourly reminders carry on", async () => {
  await enrol();
  await snoozeAt("2026-06-10T10:20:00Z"); // due at 10:30
  respond = () => 500;
  await cronRange("2026-06-10T10:25:00Z", "2026-06-10T11:10:00Z");
  assert.deepEqual(pushes.map((p) => p.ttl), [900, 600, 300]);
  respond = () => 201;
  await cronRange("2026-06-10T11:15:00Z", "2026-06-10T11:25:00Z");
  assert.equal(pushes.length, 4);
});

test("snooze: Done or Skip (clearSnooze) cancels it, and a pending retry of it", async () => {
  await enrol();
  await snoozeAt("2026-06-10T10:20:00Z");
  await sync({ clearSnooze: true });
  await cronRange("2026-06-10T10:25:00Z", "2026-06-10T10:55:00Z");
  assert.equal(pushes.length, 0);
  await snoozeAt("2026-06-10T10:20:00Z");
  respond = () => 500;
  await cron("2026-06-10T10:30:00Z");
  respond = () => 201;
  await sync({ clearSnooze: true });
  await cronRange("2026-06-10T10:35:00Z", "2026-06-10T10:55:00Z");
  assert.equal(pushes.length, 1);
});

test("snooze: finishing one after it was due cancels the retry, even without clearSnooze", async () => {
  await enrol();
  await snoozeAt("2026-06-10T10:20:00Z");
  respond = () => 500;
  await cron("2026-06-10T10:30:00Z");
  respond = () => 201;
  await sync({ lastDoneAt: at("2026-06-10T10:33:00Z") });
  await cron("2026-06-10T10:35:00Z");
  assert.equal(pushes.length, 1);
});

test("snooze: a retry of a snooze that runs into :15 is one push, not two", async () => {
  await enrol();
  await snoozeAt("2026-06-10T10:00:00Z"); // due at 10:10
  failFirst(1);
  await cronRange("2026-06-10T10:05:00Z", "2026-06-10T10:55:00Z");
  assert.equal(pushes.length, 2); // failed at :10, sent at :15
});

test("one device failing doesn't affect another", async () => {
  await enrol();
  await enrol({}, tablet);
  respond = (d) => { if (d === phone) throw new TypeError("network"); return 201; };
  await cronRange("2026-06-10T10:15:00Z", "2026-06-10T10:55:00Z");
  assert.equal(pushes.filter((p) => p.device === tablet).length, 1);
  assert.equal(pushes.filter((p) => p.device === phone).length, 3);
});

test("a KV error for one device doesn't reject the run or affect another", async () => {
  await enrol();
  await enrol({}, tablet);
  const get = env.SUBS.get;
  const phoneKey = [...store.keys()][0];
  env.SUBS.get = async (k) => { if (k === phoneKey) throw new Error("KV GET failed: 500"); return get(k); };
  await cron("2026-06-10T10:15:00Z");
  assert.deepEqual(pushes.map((p) => p.device), [tablet]);
});

test("a failed KV write after a failed push doesn't cause extra pushes", async () => {
  await enrol();
  env.SUBS.put = async () => { throw new Error("KV PUT failed: 429 Too Many Requests"); };
  respond = () => 500;
  await cronRange("2026-06-10T10:15:00Z", "2026-06-10T10:55:00Z");
  assert.equal(pushes.length, 1);
});

test("a PUT that lands during a failing push isn't overwritten, and the retry uses it", async () => {
  await enrol();
  let n = 0;
  respond = async () => {
    if (n++) return 201;
    await sync({ next: { name: "Plank", detail: "60 s" }, prefs: { tz: "UTC", startHour: 8, endHour: 18, days: [3] } });
    return 500;
  };
  await cronRange("2026-06-10T10:15:00Z", "2026-06-10T10:25:00Z");
  assert.deepEqual(pushes.map((p) => p.body), ["Squats · 3 x 10", "Plank · 60 s"]);
  assert.equal(record().prefs.endHour, 18);
});

test("a DELETE or a snooze that lands during a failing push wins", async () => {
  await enrol();
  respond = async () => { await call("DELETE", "/api/sub", { endpoint: phone.endpoint }); return 500; };
  await cron("2026-06-10T10:15:00Z");
  assert.equal(store.size, 0);

  respond = () => 201;
  await enrol();
  let n = 0;
  respond = async () => { if (n++) return 201; await snoozeAt("2026-06-10T10:15:00Z"); return 500; };
  await cron("2026-06-10T10:15:00Z");
  assert.equal(record().retryAt, null);
  await cronRange("2026-06-10T10:20:00Z", "2026-06-10T10:55:00Z");
  assert.equal(pushes.length, 2);
});

test("easy day: its label is used until local midnight, then nextAfterEasy", async () => {
  await enrol({
    prefs: { tz: "Australia/Sydney", startHour: 0, endHour: 24, days: [0, 1, 2, 3, 4, 5, 6] }, // UTC+10 in June
    next: { name: "Easy walk", detail: "5 min" },
    easyDay: "2026-06-10",
    nextAfterEasy: { name: "Pull-ups", detail: "3 x 5" },
  });
  await cron("2026-06-10T13:15:00Z"); // 23:15 on the 10th in Sydney
  await cron("2026-06-10T14:15:00Z"); // 00:15 on the 11th, still the 10th in UTC
  assert.deepEqual(pushes.map((p) => p.body), ["Easy walk · 5 min", "Pull-ups · 3 x 5"]);
});

test("easy day: bad values are dropped, and an expired one with no label after it is generic", async () => {
  await enrol({ easyDay: "10/06/2026", nextAfterEasy: { name: 5 } });
  assert.equal(record().easyDay, null);
  assert.equal(record().nextAfterEasy, null);
  await sync({ easyDay: "2026-06-09", nextAfterEasy: { name: "x".repeat(100), detail: "y".repeat(100) } });
  assert.equal(record().nextAfterEasy.name.length, 60);
  assert.equal(record().nextAfterEasy.detail.length, 80);
  await sync({ easyDay: "2026-06-09" });
  await cron("2026-06-10T10:15:00Z");
  assert.equal(pushes[0].body, "5 minutes. Up you get.");
});

test("old clients: payloads and stored records without the new fields work as before", async () => {
  await enrol();
  const key = [...store.keys()][0];
  const { easyDay, nextAfterEasy, retryAt, ...old } = record();
  assert.deepEqual([easyDay, nextAfterEasy, retryAt], [null, null, null]);
  store.set(key, JSON.stringify(old));
  failFirst(1);
  await cronRange("2026-06-10T10:15:00Z", "2026-06-11T09:10:00Z");
  assert.equal(pushes.length, 8); // 10:15 to 16:15 is 7 reminders, plus the one retry
  assert.ok(pushes.every((p) => p.body === "Squats · 3 x 10"));
});

test("enrolment: a new device, or new keys, needs the code", async () => {
  for (const enrolCode of [undefined, "wrong", 5]) {
    assert.equal((await call("PUT", "/api/sub", subBody({ enrolCode }))).status, 403);
  }
  assert.equal(store.size, 0);
  assert.equal(pushes.length, 0);
  await enrol();
  await sync(); // same keys: no code needed
  const newKeys = { ...makeDevice("phone").subscription };
  assert.equal((await call("PUT", "/api/sub", subBody({ subscription: newKeys }))).status, 403);
  assert.equal((await call("PUT", "/api/sub", subBody({ subscription: newKeys, enrolCode: "letmein" }))).status, 200);
});

test("enrolment: not stored if the check push fails", async () => {
  respond = () => 410;
  assert.equal((await call("PUT", "/api/sub", subBody({ enrolCode: "letmein" }))).status, 400);
  assert.equal(store.size, 0);
});

test("errors: an exception gives a JSON 500 with CORS headers", async () => {
  await enrol();
  env.SUBS.put = async () => { throw new Error("KV PUT failed: 429 Too Many Requests"); };
  const res = await call("PUT", "/api/sub", subBody());
  assert.equal(res.status, 500);
  assert.equal(res.headers.get("Access-Control-Allow-Origin"), ORIGIN);
  assert.deepEqual(await res.json(), { error: "server error" });
  const other = await call("PUT", "/api/sub", subBody(), { Origin: "https://evil.example" });
  assert.equal(other.status, 500);
  assert.equal(other.headers.get("Access-Control-Allow-Origin"), null);
});
