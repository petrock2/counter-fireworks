// Vercel serverless function: shared gate counts stored in Upstash Redis.
const GATES = ['baird', 'cowie', 'main', 'ury'];
const URL_ = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
const TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;

async function redis(cmd) {
  const r = await fetch(URL_, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify(cmd),
  });
  const j = await r.json();
  if (j.error) throw new Error(j.error);
  return j.result;
}

// Current counts, plus the marker that changes each time all gates are cleared.
async function read() {
  const raw = await redis(['HGETALL', 'counts']);
  let all = raw || {};
  if (Array.isArray(raw)) {
    all = {};
    for (let i = 0; i < raw.length; i += 2) all[raw[i]] = raw[i + 1];
  }
  const counts = {};
  GATES.forEach((g) => (counts[g] = parseInt(all[g], 10) || 0));
  return { counts, epoch: String(all.epoch || '0') };
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const pass = process.env.PASSCODE;
  if (!pass || !URL_ || !TOKEN) return res.status(500).json({ error: 'Server not configured' });
  if (req.headers['x-passcode'] !== pass) return res.status(401).json({ error: 'Wrong passcode' });
  try {
    if (req.method === 'POST') {
      const b = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
      if (b.clear === true) {
        // Clearing needs its own passcode, so gate staff can't wipe the totals.
        const organiser = process.env.ORGANISER_PASSCODE;
        if (!organiser) return res.status(503).json({ error: 'Clearing not set up' });
        if (b.organiser !== organiser) return res.status(403).json({ error: 'Wrong organiser passcode' });
        // One HSET, so every gate and the clear marker change together.
        await redis(['HSET', 'counts', ...GATES.flatMap((g) => [g, 0]), 'epoch', Date.now()]);
        return res.status(200).json(await read());
      }
      const d = parseInt(b.delta, 10);
      if (!GATES.includes(b.gate) || !Number.isInteger(d) || Math.abs(d) > 50) {
        return res.status(400).json({ error: 'Bad request' });
      }
      // Taps a phone saved before the last clear must not come back after it.
      if (b.epoch != null && String(b.epoch) !== String((await redis(['HGET', 'counts', 'epoch'])) || '0')) {
        return res.status(200).json(await read());
      }
      const v = await redis(['HINCRBY', 'counts', b.gate, d]);
      if (v < 0) await redis(['HINCRBY', 'counts', b.gate, -v]); // never below zero
    }
    return res.status(200).json(await read());
  } catch (e) {
    return res.status(500).json({ error: 'Database error' });
  }
};
