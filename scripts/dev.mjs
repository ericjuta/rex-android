// Local-only integration harness. The APK connects directly, without this proxy.
import http from 'node:http';
import net from 'node:net';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
const root=fileURLToPath(new URL('../web/',import.meta.url));
const socket=process.env.REX_SOCKET || `/run/user/${process.getuid()}/rex/server.sock`;
const port=Number(process.env.PORT || 4189);
const types={'.html':'text/html','.js':'text/javascript','.mjs':'text/javascript','.css':'text/css','.wasm':'application/wasm','.json':'application/json'};
const server=http.createServer(async(req,res)=>{
  try {
    const url=new URL(req.url,'http://localhost');
    const relative=decodeURIComponent(url.pathname==='/'?'/index.html':url.pathname);
    const target=path.resolve(root,`.${relative}`);
    if(!target.startsWith(root)) {res.writeHead(403).end();return;}
    const bytes=await readFile(target);
    res.writeHead(200,{'Content-Type':types[path.extname(target)] || 'application/octet-stream','Cache-Control':'no-store'}).end(bytes);
  } catch {res.writeHead(404).end('Not found');}
});
server.on('upgrade',(req,downstream,head)=>{
  const allowedOrigins=[`http://127.0.0.1:${port}`,`http://localhost:${port}`];
  if(!allowedOrigins.includes(req.headers.origin) || !['/api/control','/api/data'].includes(req.url)) {downstream.destroy();return;}
  const upstream=net.createConnection(socket,()=>{
    const headers=Object.entries(req.headers).filter(([key])=>key!=='origin').map(([key,value])=>`${key}: ${value}`).join('\r\n');
    upstream.write(`GET ${req.url} HTTP/1.1\r\n${headers}\r\n\r\n`);
    if(head.length) upstream.write(head);
    downstream.pipe(upstream).pipe(downstream);
  });
  upstream.on('error',()=>downstream.destroy());
  downstream.on('error',()=>upstream.destroy());
  downstream.on('close',()=>upstream.destroy());
});
server.listen(port,'127.0.0.1',()=>console.log(`Rex Pocket smoke server: http://127.0.0.1:${port}`));
