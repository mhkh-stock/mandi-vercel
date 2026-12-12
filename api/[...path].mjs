// Vercel Node function: adapts Node req/res to the app's web-standard handler.
import { createHandler } from '../lib/core.mjs';
import { getStore, getBlobStore } from '../lib/db.mjs';
let handler=null;
export default async function(req,res){
  try{
    if(!handler) handler=createHandler({store:getStore(), env:process.env, blobStore:getBlobStore});
    const proto=req.headers['x-forwarded-proto']||'https';
    // Deep /api/* paths arrive via the vercel.json rewrite
    // (/api/:path* -> /api/handler?__path=:path*) because the Hobby plan
    // caps a deployment at 12 functions — one function serves every route.
    // Reconstruct the original pathname; keep the real query string.
    const u=new URL(req.url, `${proto}://${req.headers.host}`);
    const deep=u.searchParams.get('__path');
    if(deep!==null){
      u.pathname='/api/'+deep.split('/').map(encodeURIComponent).join('/');
      u.searchParams.delete('__path');
    }
    if(u.pathname==='/api/health') u.pathname='/health';
    const url=u.toString();
    const chunks=[]; for await(const c of req) chunks.push(c);
    const body=Buffer.concat(chunks);
    const request=new Request(url,{method:req.method,headers:req.headers,
      body:['GET','HEAD'].includes(req.method)?undefined:body});
    const response=await handler(request);
    res.statusCode=response.status;
    response.headers.forEach((v,k)=>res.setHeader(k,v));
    res.end(Buffer.from(await response.arrayBuffer()));
  }catch(e){
    console.error(e);
    res.statusCode=500; res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify({error:'internal error'}));
  }
}
