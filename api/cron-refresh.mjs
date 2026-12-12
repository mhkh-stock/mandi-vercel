import { runAmisRefresh } from '../lib/core.mjs';
import { getStore } from '../lib/db.mjs';
export default async function(req,res){
  if(process.env.CRON_SECRET && req.headers.authorization!==`Bearer ${process.env.CRON_SECRET}`){
    res.statusCode=401; return res.end('unauthorized'); }
  if(process.env.AMIS_AUTO_REFRESH==='0'){ res.statusCode=200; return res.end('disabled'); }
  const r=await runAmisRefresh({store:getStore(),env:process.env});
  res.statusCode=200; res.setHeader('Content-Type','application/json');
  res.end(JSON.stringify(r));
}
