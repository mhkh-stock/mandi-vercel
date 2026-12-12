import { runAmisRefresh } from '../lib/core.mjs';
import { getStore } from '../lib/db.mjs';
export default async function(req,res){
  // Fail closed like admin/registration: without CRON_SECRET this was a
  // public unauthenticated write endpoint (anyone could trigger a refresh).
  // Set CRON_SECRET in Vercel env; Vercel Cron then sends it as Bearer.
  if(!process.env.CRON_SECRET){
    res.statusCode=503; res.setHeader('Content-Type','application/json');
    return res.end(JSON.stringify({error:'cron is not configured (CRON_SECRET unset) — refresh fails closed'})); }
  if(req.headers.authorization!==`Bearer ${process.env.CRON_SECRET}`){
    res.statusCode=401; return res.end('unauthorized'); }
  if(process.env.AMIS_AUTO_REFRESH==='0'){ res.statusCode=200; return res.end('disabled'); }
  const r=await runAmisRefresh({store:getStore(),env:process.env});
  res.statusCode=200; res.setHeader('Content-Type','application/json');
  res.end(JSON.stringify(r));
}
