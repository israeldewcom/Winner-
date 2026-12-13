import { createServer } from 'node:http';

export async function fakeWorld() {
  const w = { head: 1000, logs: [], down: false, mail: [] };
  const chains = { '/base': 84532, '/eth': 11155111 };
  const server = createServer(async (req, res) => {
    let body = ''; for await (const c of req) body += c;
    const send = (d, s = 200) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(d)); };
    if (req.url.startsWith('/rate')) return send({ 'usd-coin': { ngn: 1500 }, tether: { ngn: 1500 } });
    if (req.url === '/mail') { w.mail.push(JSON.parse(body)); return send({ id: 'x' }); }
    if (w.down) return send({}, 500);
    const { method, params } = JSON.parse(body);
    let result = null;
    if (method === 'eth_chainId') result = '0x' + chains[req.url].toString(16);
    if (method === 'eth_blockNumber') result = '0x' + w.head.toString(16);
    if (method === 'eth_getBlockByNumber') result = { timestamp: '0x' + Math.floor(Date.now() / 1000).toString(16) };
    if (method === 'eth_getLogs') {
      const f = params[0];
      result = req.url !== '/base' ? [] : w.logs.filter(l => Number(l.blockNumber) >= Number(f.fromBlock) && Number(l.blockNumber) <= Number(f.toBlock)
        && l.address === f.address.toLowerCase() && f.topics[2].includes(l.topics[2]));
    }
    if (method === 'eth_getTransactionReceipt') {
      const logs = req.url === '/base' ? w.logs.filter(l => l.transactionHash === params[0]) : [];
      result = logs.length ? { status: '0x1', blockNumber: logs[0].blockNumber, blockHash: '0x' + 'b'.repeat(64), logs } : null;
    }
    send({ jsonrpc: '2.0', id: 1, result });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  w.url = `http://127.0.0.1:${server.address().port}`;
  w.close = () => server.close();
  let n = 0;
  w.pay = (to, value, token = '0x036cbd53842c5426634e7929541ec2318f3dcf7e') => {
    const hash = '0x' + (++n).toString(16).padStart(64, '0');
    w.head++;
    w.logs.push({ transactionHash: hash, logIndex: '0x0', blockNumber: '0x' + w.head.toString(16), blockHash: '0x' + 'b'.repeat(64), address: token,
      topics: ['0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef', '0x' + '0'.repeat(24) + '1'.repeat(40), '0x' + '0'.repeat(24) + to.slice(2)],
      data: '0x' + BigInt(value).toString(16) });
    return hash;
  };
  return w;
}
export function client(base) {
  let cookie = '';
  return async (method, path, body, extra = {}) => {
    const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', 'x-requested-with': 'nairapay', cookie, ...extra },
      body: body ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    return { status: res.status, body: await res.json() };
  };
}
