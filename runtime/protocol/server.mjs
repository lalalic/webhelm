// Existing newline-delimited JSON IPC framing; independent of daemon internals.
export function createIpcServer({handle,onStart,onFinish}) {
return function serve(conn) {
  let buffer = '', dispatched = false;
  conn.on('error',()=>{ /* A disconnected client must not crash the daemon. */ });
  conn.setEncoding('utf8');
  conn.on('data', async (chunk) => {
    if(dispatched)return;
    buffer += chunk;
    if(buffer.length>8_000_000){
      dispatched=true;
      if(!conn.destroyed)conn.end(JSON.stringify({error:'WebHelm IPC request too large'})+'\n');
      return;
    }
    const newline = buffer.indexOf('\n');
    if (newline < 0 || dispatched) return;
    dispatched=true;
    const raw = buffer.slice(0, newline);
    onStart();
    try {
      const reply = await handle(JSON.parse(raw));
      if(!conn.destroyed)conn.end(JSON.stringify(reply) + '\n');
    } catch (error) {
      if(!conn.destroyed)conn.end(JSON.stringify({ error: `${error.name}: ${error.message}` }) + '\n');
    } finally { onFinish(); }
  });
}

}
