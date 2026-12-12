import { assert, assertEquals, assertRejects } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { fetchImageFile } from './polza-file.ts';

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
    const error = await assertRejects(()=>fetchImageFile(address,{},parts(mode).fetcher));
    assert(!String(error).includes('secret'));
  }
  await assertRejects(()=>fetchImageFile(address,{},async()=>new Response(null,{
    status:206,headers:{etag:'"same"','content-range':'bytes 0-1/21000000'},
  })));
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
