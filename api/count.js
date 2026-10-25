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

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const pass = process.env.PASSCODE;
  if (!pass || !URL_ || !TOKEN) return res.status(500).json({ error: 'Server not configured' });
  if (req.headers['x-passcode'] !== pass) return res.status(401).json({ error: 'Wrong passcode' });
  try {
    if (req.method === 'POST') {
      const b = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
      const d = parseInt(b.delta, 10);
      if (!GATES.includes(b.gate) || !Number.isInteger(d) || Math.abs(d) > 50) {
        return res.status(400).json({ error: 'Bad request' });
      }
      const v = await redis(['HINCRBY', 'counts', b.gate, d]);
      if (v < 0) await redis(['HINCRBY', 'counts', b.gate, -v]); // never below zero
    }
    const raw = await redis(['HGETALL', 'counts']);
    const counts = {};
    GATES.forEach((g) => (counts[g] = 0));
    if (Array.isArray(raw)) {
      for (let i = 0; i < raw.length; i += 2) if (raw[i] in counts) counts[raw[i]] = parseInt(raw[i + 1], 10) || 0;
    } else if (raw && typeof raw === 'object') {
      for (const k in raw) if (k in counts) counts[k] = parseInt(raw[k], 10) || 0;
    }
    return res.status(200).json({ counts });
  } catch (e) {
    return res.status(500).json({ error: 'Database error' });
  }
};
