// Vercel serverless function: shared gate counts stored in Upstash Redis.
// Everything lives in one hash, `counts`: a field per gate id with its count, `epoch`,
// and `name:<id>` for each gate that was renamed or added in the app.
const DEFAULT_GATES = { baird: 'Baird Terrace Gate', cowie: 'Cowie Bridge', main: 'Main Gate', ury: 'Ury Bridge' };
const MAX_GATES = 20;
const MAX_NAME = 40;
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

// Current gates and counts, plus the marker that changes each time all gates are cleared.
async function read() {
  const raw = await redis(['HGETALL', 'counts']);
  let all = raw || {};
  if (Array.isArray(raw)) {
    all = {};
    for (let i = 0; i < raw.length; i += 2) all[raw[i]] = raw[i + 1];
  }
  // Added gates have ids that start with their creation time, so sorting keeps them in order.
  const added = Object.keys(all)
    .filter((k) => k.startsWith('name:'))
    .map((k) => k.slice(5))
    .filter((id) => !Object.hasOwn(DEFAULT_GATES, id))
    .sort();
  const gates = [...Object.keys(DEFAULT_GATES), ...added].map((id) => ({
    id,
    name: String(all['name:' + id] || DEFAULT_GATES[id]),
  }));
  const counts = {};
  gates.forEach((g) => (counts[g.id] = parseInt(all[g.id], 10) || 0));
  return { gates, counts, epoch: String(all.epoch || '0') };
}

// Clearing and editing gates need their own passcode, so gate staff can't do either.
// Returns true if the request may go on; otherwise it has already been answered.
function organiserOk(b, res) {
  const organiser = process.env.ORGANISER_PASSCODE;
  if (!organiser) res.status(503).json({ error: 'Organiser passcode not set up' });
  else if (b.organiser !== organiser) res.status(403).json({ error: 'Wrong organiser passcode' });
  else return true;
  return false;
}

// edits: [{ id, name }] renames a gate, [{ name }] adds one. All are saved together or not at all.
async function editGates(edits, res) {
  const { gates } = await read();
  const fields = [];
  if (!Array.isArray(edits) || !edits.length || edits.length > MAX_GATES) {
    return res.status(400).json({ error: 'Bad request' });
  }
  for (const [i, e] of edits.entries()) {
    const name = e && typeof e.name === 'string' ? e.name.trim().replace(/\s+/g, ' ') : '';
    if (!name || name.length > MAX_NAME) {
      return res.status(400).json({ error: 'Gate names must be 1 to ' + MAX_NAME + ' characters' });
    }
    let id = e.id;
    if (id == null) {
      id = 'g' + Date.now() + String(i).padStart(2, '0') + Math.random().toString(36).slice(2, 6);
      gates.push({ id, name });
      fields.push(id, 0);
    } else {
      const gate = gates.find((g) => g.id === id);
      if (!gate) return res.status(400).json({ error: 'That gate no longer exists' });
      gate.name = name;
    }
    fields.push('name:' + id, name);
  }
  if (gates.length > MAX_GATES) return res.status(400).json({ error: 'You can have up to ' + MAX_GATES + ' gates' });
  if (new Set(gates.map((g) => g.name.toLowerCase())).size < gates.length) {
    return res.status(400).json({ error: 'Two gates have the same name' });
  }
  await redis(['HSET', 'counts', ...fields]);
  return res.status(200).json(await read());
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
        if (!organiserOk(b, res)) return;
        const { gates } = await read();
        // One HSET, so every gate and the clear marker change together.
        await redis(['HSET', 'counts', ...gates.flatMap((g) => [g.id, 0]), 'epoch', Date.now()]);
        return res.status(200).json(await read());
      }
      if (b.edit !== undefined) {
        if (!organiserOk(b, res)) return;
        return await editGates(b.edit, res);
      }
      const d = parseInt(b.delta, 10);
      if (typeof b.gate !== 'string' || !Number.isInteger(d) || Math.abs(d) > 50) {
        return res.status(400).json({ error: 'Bad request' });
      }
      const [epoch, name] = await redis(['HMGET', 'counts', 'epoch', 'name:' + b.gate]);
      if (!name && !Object.hasOwn(DEFAULT_GATES, b.gate)) return res.status(400).json({ error: 'Unknown gate' });
      // Taps a phone saved before the last clear must not come back after it.
      if (b.epoch != null && String(b.epoch) !== String(epoch || '0')) {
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
