import { assert, assertEquals, assertMatch } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { signPayload } from '../_shared/prodamus.ts';

Deno.test('Prodamus verifies the signed callback and acknowledges only a durable decision', async t => {
  const old = { serve: Deno.serve, fetch, log: console.log, warn: console.warn, error: console.error };
  const env = { SUPABASE_URL: 'https://billing.invalid', SUPABASE_ANON_KEY:'fixture',
    SUPABASE_SERVICE_ROLE_KEY:'fixture', BOT_TOKEN:'fixture', BOT_USERNAME:'fixture_bot',
    ADMIN_IDS:'', PRODAMUS_SECRET:'local_test_only', REFEREE_BONUS:'5', REFERRER_BONUS:'10' };
  const saved = Object.keys(env).map(k=>[k,Deno.env.get(k)] as const);
  for (const [k,v] of Object.entries(env)) Deno.env.set(k,v);
  let handler!: (req: Request) => Promise<Response>;
  Deno.serve = ((cb: unknown) => { handler = cb as typeof handler; return {}; }) as typeof Deno.serve;
  const logs: string[] = [], messages: {chat_id:number;text:string}[] = [];
  const calls: Record<string,unknown>[] = [];
  const tasks: Promise<unknown>[] = [];
  const runtime = globalThis as typeof globalThis & {EdgeRuntime?:{waitUntil:(p:Promise<unknown>)=>void}};
  const oldRuntime=runtime.EdgeRuntime;
  runtime.EdgeRuntime={waitUntil:p=>tasks.push(p)};
  console.log=console.warn=console.error=(...parts)=>logs.push(parts.join(' '));
  const ref='lf2-0123456789abcdef01234567';
  const txn='12345678-1234-1234-1234-123456789012';
  const applied={status:'applied',user_id:201,credits:20,price_rub:700,balance:28};
  let receipt: Record<string,unknown>|null=null;
  globalThis.fetch=async (input,init)=>{
    const req=new Request(input,init);
    const url=new URL(req.url);
    if(url.origin===env.SUPABASE_URL && url.pathname==='/rest/v1/rpc/settle_payment'){
      calls.push(await req.json());
      return receipt ? Response.json(receipt) : Response.json({code:'XX000',message:'private payload'},{status:503});
    }
    if(url.origin===env.SUPABASE_URL && url.pathname==='/rest/v1/users')return Response.json([{id:101}]);
    if(url.origin==='https://api.telegram.org' && url.pathname.endsWith('/sendMessage')){
      messages.push(await req.json());
      return Response.json({ok:true});
    }
    throw new Error('no external network');
  };
  try {
    await import('./index.ts');
    const post=async (fields:Record<string,string>={},bad=false)=>{
      const values = {payment_status:'success',order_id:txn,order_num:ref,sum:'700.00',currency:'rub',...fields};
      const signature=await signPayload(values,env.PRODAMUS_SECRET);
      const res=await handler(new Request('https://test.invalid/',{method:'POST',body:new URLSearchParams(values),
        headers:{Sign:bad?'0'.repeat(64):signature}}));
      await Promise.all(tasks.splice(0));
      return {status:res.status,body:await res.json()};
    };
    await t.step('invalid signature and failed charge do not enter settlement',async()=>{
      assertEquals((await post({},true)).status,403);
      assertEquals((await post({payment_status:'failed'})).body.ignored,true);
      assertEquals(calls.length,0);
    });
    await t.step('database failure remains retryable',async()=>{
      assertEquals((await post()).status,503);
      assertEquals(messages.length,0);
      assertEquals(calls.at(-1)?.p_provider_id,txn);
      assertEquals(calls.at(-1)?.p_order_ref,ref);
      assertEquals(calls.at(-1)?.p_legacy,null);
    });
    await t.step('real order and both rewards are recorded by a single RPC',async()=>{
      const before=calls.length;
      receipt={...applied,referrer_id:301};
      assertEquals((await post()).body.credited,20);
      assertEquals(calls.length,before+1);
      assertEquals(messages.map(m=>m.chat_id).sort(),[101,201,301]);
      assertEquals(calls.at(-1)?.p_referrer_bonus,10);
      assertEquals(calls.at(-1)?.p_referee_bonus,5);
    });
    await t.step('gift code goes to its buyer only and duplicate delivery does nothing',async()=>{
      messages.length=0;
      receipt={...applied,gift:true};
      const response=await post();
      const code=String(calls.at(-1)?.p_gift_code);
      assertMatch(code,/^DAR-[A-Z2-9]{16}$/);
      assertEquals(response.body,{ok:true,gift:true});
      assertEquals(messages.filter(m=>m.text.includes(code)).map(m=>m.chat_id),[201]);
      const count=messages.length;
      receipt={status:'duplicate'};
      assertEquals((await post()).body.duplicate,true);
      assertEquals(messages.length,count);
    });
    await t.step('unidentified successes go to review, older URL formats remain recognizable',async()=>{
      receipt={status:'review',reason:'invalid_payment_id',review_id:'fixture'};
      assertEquals((await post({order_id:''})).body.review,true);
      assertEquals(calls.at(-1)?.p_provider_id,'');
      await post({order_num:'',order_id:'lfg-201-p20-0123456789'});
      assertEquals(calls.at(-1)?.p_legacy,{user_id:201,package_id:'p20',price_rub:700,credits:20,gift:true});
      assert(!logs.some(line=>line.includes('DAR-')||line.includes('private payload')||line.includes(txn)));
    });
  } finally {
    if(oldRuntime)runtime.EdgeRuntime=oldRuntime;else delete runtime.EdgeRuntime;
    console.warn=old.warn; console.error=old.error;console.log=old.log;
    Deno.serve=old.serve;globalThis.fetch=old.fetch;
    for(const [k,v] of saved) v===undefined?Deno.env.delete(k):Deno.env.set(k,v);
  }
});
