// Swift Linux test transport only. No credentials, signing or protocol here.
import WebSocket from "ws";
import {once} from "node:events";
const endpoint=process.argv[2];
if (process.platform!=="linux" || !/^ws:\/\/127\.0\.0\.1:\d+\/ade\/connect$/.test(endpoint)) {
  throw Error("Only the generated loopback test address is permitted.");
}
const ws=new WebSocket(endpoint,{origin:"http://127.0.0.1",perMessageDeflate:false,maxPayload:32*1024*1024});
setTimeout(()=>ws.terminate(),45000).unref();
ws.on("close",()=>process.exit());
ws.on("message",(bytes,binary)=>{
  const header=Buffer.alloc(5);
  header[0]=binary ? 1 : 0;
  header.writeUInt32BE(bytes.length,1);
  process.stdout.write(Buffer.concat([header,bytes]));
});
await once(ws,"open");
let buffer=Buffer.alloc(0);
for await(const chunk of process.stdin) {
  buffer=Buffer.concat([buffer,chunk]);
  while (buffer.length>=5) {
    const size=buffer.readUInt32BE(1);
    if(size>768*1024) throw Error("oversized test frame");
    if(buffer.length<5+size) break;
    ws.send(buffer.subarray(5,5+size),{binary:buffer[0]===1});
    buffer=buffer.subarray(5+size);
  }
}
ws.close();
