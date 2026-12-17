import { assert, assertEquals, assertRejects } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { fetchImageFile } from './polza-file.ts';
import { BodyError } from './http-body.ts';

const address = 'https://s3.polza.ai/fixture.jpg?token=secret';
const original = Uint8Array.from({length: 605901}, (_,i) => i % 251);
function parts(mode: 'ok'|'etag'|'offset'|'short'|'interruption') {
  const reads: number[] = [];
  let broken = false;
  const fetcher: typeof fetch = async (url, init) => {
    assertEquals(String(url), address);
    assertEquals(init?.redirect, 'error');
    assertEquals(init?.method, 'GET');
    const headers = new Headers(init?.headers);
    assert(!headers.has('authorization'));
    const match = /^bytes=(\d+)-(\d+)$/.exec(headers.get('range') ?? '')!;
    const start = Number(match[1]), end = Math.min(original.length - 1, Number(match[2]));
    reads.push(start);
    if (start) assertEquals(headers.get('if-match'), '"fixed"');
    const fail = start === 131072;
    if (fail && mode === 'interruption' && !broken) {
      broken = true;
      throw new TypeError('broken connection');
    }
    return new Response(original.slice(start, fail && mode === 'short' ? end : end+1), {
      status: 206, headers: {
        'content-range': 'bytes '+(fail && mode === 'offset' ? start+1 : start)+'-'+end+'/'+original.length,
        etag: fail && mode === 'etag' ? '"diff"' : '"fixed"',
      },
    });
  };
  return {reads,fetcher};
}
Deno.test('Polza ranges reconstruct exact bytes and retry only an interrupted chunk', async () => {
  for (const mode of ['ok','interruption'] as const) {
    const {reads,fetcher} = parts(mode);
    const response = await fetchImageFile(address,{},fetcher);
    assertEquals(new Uint8Array(await response.arrayBuffer()),original);
    assertEquals(reads.filter(s=>s===0).length,1);
    assertEquals(reads.filter(s=>s===131072).length,mode==='ok'?1:2);
  }
});
Deno.test('Polza ranges reject inconsistent, shifted, truncated and oversized objects', async () => {
  for (const mode of ['etag','offset','short'] as const) {
    const {reads,fetcher} = parts(mode);
    const error = await assertRejects(()=>fetchImageFile(address,{},fetcher));
    assert(!String(error).includes('secret'));
    assertEquals(reads.filter(s=>s===131072).length,mode==='short'?2:1);
  }
  await assertRejects(()=>fetchImageFile(address,{},async()=>new Response(null,{
    status:206,headers:{etag:'"same"','content-range':'bytes 0-1/21000000'},
  })));
});
Deno.test('Polza retries only the affected part after a short read, temporary error or body timeout', async () => {
  for (const failure of ['short','timeout','http'] as const) {
    const {reads,fetcher}=parts('ok');
    let once=true;
    const result=await fetchImageFile(address,{},async (url,init)=>{
      const response=await fetcher(url,init);
      if (!once || !new Headers(init?.headers).get('range')?.startsWith('bytes=131072-')) return response;
      once=false;
      const data=await response.arrayBuffer();
      if (failure==='timeout') throw new BodyError('body_timeout',408);
      if (failure==='http') return new Response(null,{status:503});
      return new Response(data.slice(0,-1),{status:206,headers:response.headers});
    });
    assertEquals(new Uint8Array(await result.arrayBuffer()),original);
    assertEquals(reads.filter(s=>s===0).length,1);
    assertEquals(reads.filter(s=>s===131072).length,2);
  }
});
Deno.test('Polza full-file servers and non-CDN hosts keep ordinary downloads', async () => {
  for (const url of [address,'https://polza.ai/elsewhere']) {
    const result = await fetchImageFile(url,{},async (_,init)=>{
      assertEquals(new Headers(init?.headers).has('range'),url===address);
      return new Response('file');
    });
    assertEquals(await result.text(),'file');
  }
});

Deno.test('short Polza reads close the connection, cap concurrency and pin every part to one ETag', async () => {
  let active=0,peak=0,calls=0;
  const small = await fetchImageFile(address, {redirect:'error'}, async (_url,init)=>{
    const h=new Headers(init?.headers);
    const [,a,b]=/^bytes=(\d+)-(\d+)$/.exec(h.get('range')!)!;
    const start=Number(a),end=Math.min(original.length-1,Number(b));
    assertEquals(h.get('connection'),'close');
    assertEquals(h.get('if-match'),start ? '"v1"' : null);
    assert(!h.has('authorization'));
    assert(end-start+1<=16384);
    calls++; peak=Math.max(peak,++active);
    await Promise.resolve();
    active--;
    return new Response(original.slice(start,end+1),{status:206,headers:{
      'content-range':`bytes ${start}-${end}/${original.length}`,etag:'"v1"',
    }});
  },'small');
  assertEquals(new Uint8Array(await small.arrayBuffer()),original);
  assertEquals(calls,Math.ceil(original.length/16384));
  assert(peak<=8);
});

Deno.test('one missing response cannot consume the entire recovery deadline', async () => {
  const source = original.subarray(0, 40000);
  const caller = AbortSignal.timeout(9000);
  const seen: number[] = [];
  const response = await fetchImageFile(address, {signal:caller}, async (_url,init)=>{
    const headers = new Headers(init?.headers);
    const [,a,b] = /^bytes=(\d+)-(\d+)$/.exec(headers.get('range')!)!;
    const start = Number(a), end = Math.min(source.length - 1, Number(b));
    seen.push(start);
    if (start === 16384 && seen.filter(i=>i===start).length === 1) {
      // The file server accepted the GET and never returned its headers.
      return await new Promise<Response>((_,reject)=>{
        const signal = init!.signal!;
        signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
      });
    }
    assertEquals(headers.get('if-match'),start ? '"same"' : null);
    return new Response(source.slice(start,end+1), {status:206,headers:{
      'content-range':`bytes ${start}-${end}/${source.length}`,etag:'"same"',
    }});
  },'small');
  assert(!caller.aborted);
  assertEquals(new Uint8Array(await response.arrayBuffer()),source);
  assertEquals(seen,[0,16384,32768,16384]);
});

Deno.test('small range recovery stops on caller cancellation or a changed object',async()=>{
  for(const failure of ['cancel','version'] as const){
    const ctl = new AbortController();
    let calls = 0;
    await assertRejects(()=>fetchImageFile(address, {signal:ctl.signal},async (_url,init)=>{
      calls++;
      if(calls===1)return new Response(original.slice(0,16384),{status:206,headers:{
        etag:'"first"','content-range':'bytes 0-16383/20000',
      }});
      assertEquals(new Headers(init?.headers).get('if-match'),'"first"');
      if(failure==='cancel'){ctl.abort();throw new TypeError('stopped');}
      return new Response(original.slice(16384,20000),{status:206,headers:{
        etag:'"changed"','content-range':'bytes 16384-19999/20000',
      }});
    },'small'));
    assertEquals(calls,2);
  }
});
