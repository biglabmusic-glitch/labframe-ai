import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
const token = '123456:billing-local-fixture';
const origin = 'https://billing-fixture.invalid';
async function initData(id: number) {
  const data = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({ id }) });
  const encoder = new TextEncoder();
  const hmac = async (key: BufferSource, text: string) => {
    const imported = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    return new Uint8Array(await crypto.subtle.sign('HMAC', imported, encoder.encode(text)));
  };
  const secret = await hmac(encoder.encode('WebAppData'), token);
  const digest = await hmac(secret, [...data].map(([key, value]) => `${key}=${value}`).sort().join('\n'));
  data.set('hash', [...digest].map((byte) => byte.toString(16).padStart(2, '0')).join(''));
  return data.toString();
}

Deno.test('buyer-only payment links and status',async t=>{
  const original={fetch,serve:Deno.serve};
  const settings={SUPABASE_URL:origin, SUPABASE_SERVICE_ROLE_KEY:'fixture',SUPABASE_ANON_KEY:'fixture',BOT_TOKEN:token,PRODAMUS_FORM_URL:'https://checkout.invalid'};
  const saved=Object.keys(settings).map(k=>[k,Deno.env.get(k)] as const);
  for(const [k,v] of Object.entries(settings))Deno.env.set(k,v);
  let handler!:(req:Request)=>Promise<Response>;
  Deno.serve=((cb:unknown)=>{handler=cb as typeof handler;return {};}) as typeof Deno.serve;
  const orderId='lf2-123456781234567812345678';
  const key=crypto.randomUUID();
  const quote={order_ref:orderId,package_id:'p20',price_rub:700,credits:20,gift:true,first_payment_id:'',review_at:''};
  const requests:Record<string,unknown>[]=[];
  let fault='';
  globalThis.fetch=async(input,init)=>{
    const req=new Request(input,init), url=new URL(req.url);
    if(url.origin!==origin) throw new Error('isolated requests only');
    const dbError=()=>Response.json({message:'offline'},{status:503});
    if(url.pathname.endsWith('/users')){
      if(fault===req.method)return dbError();
      return Response.json(req.method==='POST'?null:[{banned:fault==='banned'}]);
    }
    if(url.pathname.endsWith('/rpc/open_payment_order')){
      requests.push(await req.json());
      return Response.json(quote);
    }
    const params=url.searchParams;
    if(url.pathname.endsWith('/payment_orders')){
      if(fault==='read')return dbError();
      return Response.json(params.get('user_id')==='eq.201' && params.get('order_ref')==='eq.'+orderId?[quote]:[]);
    }
    if(url.pathname.endsWith('/gifts')){
      if(params.get('buyer_id')!=='eq.201'||params.get('order_id')!=='eq.paid')return dbError();
      return Response.json([{claimed_at:'2026-01-01',claimed_by:null}]);
    }
    throw new Error('unexpected fixture query');
  };
  try{
    await import('./index.ts');
    const send=async(id:number,body?:unknown)=>{
      const req=new Request('https://test.invalid/payment-link'+(body?'':'?orderId='+orderId),{
        headers:id?{'x-telegram-initdata':await initData(id)}:{},
        ...(body?{method:'POST',body:JSON.stringify(body)}:{}),
      });
      const res=await handler(req);
      return {status:res.status,data:await res.json()};
    };
    const input={packageId:'p20',gift:true,requestKey:key,priceRub:1,credits:9000,userId:401};
    await t.step('authorization, buyer state and typed gift flag are mandatory',async()=>{
      assertEquals((await send(0)).status,401);
      assertEquals((await send(0,input)).status,401);
      for (fault of ['GET','POST','banned'])assertEquals((await send(201,input)).status,fault==='banned'?403:503);
      fault='';
      assertEquals((await send(201,{...input,gift:'true'})).status,400);
      assertEquals((await send(201,{...input,requestKey:''})).status,400);
      assertEquals(requests.length,0);
    });
    await t.step('the stored server quote controls the URL, not client values',async()=>{
      const {data}=await send(201,input);
      const params=new URL(data.url).searchParams;
      assertEquals(params.get('products[0][price]'),'700');
      assertEquals(params.get('order_id'),orderId);
      assertEquals(requests[0],{p_user_id:201,p_request_key:key,p_package_id:'p20',p_credits:20,p_price:700,p_gift:true});
      assertEquals((await send(202)).status,404);
      assertEquals((await send(201)).data.paid,false);
      fault='read';
      assertEquals((await send(201)).status,503);
      fault='';
    });
    await t.step('held or paid checkouts never issue another payment link or leak a gift code',async()=>{
      quote.review_at='2026-01-01';
      const held=(await send(201,input)).data;
      assertEquals([held.review,held.url],[true,'']);
      quote.first_payment_id='paid';
      const settled=(await send(201,input)).data;
      assertEquals([settled.paid,settled.review,settled.url],[true,false,'']);
      assertEquals((await send(201)).data,{orderId,packageId:'p20',priceRub:700,credits:20,gift:true,paid:true,review:false,giftClaimed:true});
    });
  }finally{
    Deno.serve=original.serve;globalThis.fetch=original.fetch;
    for(const [k,v] of saved)v===undefined?Deno.env.delete(k):Deno.env.set(k,v);
  }
});
