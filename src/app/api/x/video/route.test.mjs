import assert from "node:assert/strict";
import { test } from "node:test";
import { GET, HEAD } from "./route.ts";
import { groupFeedMedia, xVideoUrl } from "../../../../lib/feed-media.ts";

const path = "https://video.twimg.com/amplify_video/2122726762077687808/vid/avc1/";
const small = path + "480x270/jK9fb8I9F6V_9QhB.mp4";
const large = path + "1920x1080/376TikCzzSfE8pwV.mp4";
const poster = "https://pbs.twimg.com/amplify_video_thumb/2122726762077687808/img/example.jpg";
const request = (url, init) => new Request("http://localhost/api/x/video?src=" + encodeURIComponent(url), init);

test("resolutions, repeated copies and a poster form one video; different media stay separate", () => {
  const entry = previewUrl => ({ previewUrl, kind: "video" });
  const other = small.replace("2122726762077687808", "12345");
  const groups = groupFeedMedia([entry(small), entry(large), entry(small), entry(poster), entry(other)]);
  assert.deepEqual(groups.map(g => g.urls), [[small, large], [other]]);
  assert.equal(groups[0].media.previewUrl, poster);
});

test("only known X CDN MP4s and a single byte range reach the upstream", async t => {
  const fetch = t.mock.method(globalThis, "fetch", () => { throw Error("unexpected request"); });
  for (const invalid of ["http://video.twimg.com/amplify_video/a.mp4", "https://example.com/movie.mp4", path + "file.html"]) {
    assert.equal(xVideoUrl(invalid), null);
    assert.equal((await GET(request(invalid))).status, 400);
  }
  assert.equal((await GET(request(small, {headers: {range: "bytes=0-5,10-50"}}))).status, 416);
  assert.equal(fetch.mock.callCount(), 0);
});

test("X animated GIF thumbnails recover the matching MP4, ordinary photos stay photos", () => {
  const thumb = "https://pbs.twimg.com/tweet_video_thumb/HX_VrVTXkAA5DiZ.jpg";
  const gif = { kind: "gif", previewUrl: thumb };
  assert.deepEqual(groupFeedMedia([gif])[0].urls, ["https://video.twimg.com/tweet_video/HX_VrVTXkAA5DiZ.mp4"]);
  assert.deepEqual(groupFeedMedia([{kind:"image", previewUrl:thumb}])[0].urls, []);
});

test("GET preserves byte seeking and HEAD only returns metadata", async t => {
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url.href, small);
    assert.equal(init.redirect, "error");
    if (init.method === "HEAD") return new Response(null, {headers: {"content-type":"video/mp4", "content-length":"99"}});
    assert.equal(init.headers.Range, "bytes=2-4");
    return new Response(new Uint8Array([2,3,4]), {status:206, headers:{
      "content-type":"video/mp4","content-range":"bytes 2-4/99","accept-ranges":"bytes","content-length":"3",
    }});
  });
  const partial = await GET(request(small, {headers:{Range:"bytes=2-4"}}));
  assert.equal(partial.status,206);
  assert.equal(partial.headers.get("content-range"),"bytes 2-4/99");
  assert.deepEqual([...new Uint8Array(await partial.arrayBuffer())],[2,3,4]);
  const head = await HEAD(request(small,{method:"HEAD"}));
  assert.equal(head.headers.get("content-length"),"99");
  assert.equal(head.body,null);
});
