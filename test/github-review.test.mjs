import test from "node:test";
import assert from "node:assert/strict";
import { pullRequest } from "../dist/git-pr.js";
import { reviewLines } from "../dist/github-review.js";

const patch = "@@ -10,2 +30,3 @@ test\n same\n-old\n+new\n+next\n\\ No newline at end of file\n@@ -82 +99 @@\n-abc\n+xyz";
const sha = "a".repeat(40), base_sha = "b".repeat(40);
const anchor = {number:7,sha,base_sha,path:"src/项目 x.ts",line:11,side:"LEFT"};
const thread = {id:"PRRT_12",path:anchor.path,diffSide:"LEFT",line:11,isOutdated:false,isResolved:false,
  viewerCanResolve:true,viewerCanUnresolve:true,viewerCanReply:true,comments:{totalCount:2,nodes:[
    {fullDatabaseId:"4200000015",body:"first",originalCommit:{oid:"d".repeat(40)},author:{login:"aaa"}},
    {fullDatabaseId:"4200000016",body:"reply",author:{login:"bbb"}},
  ]}};
const target = {...anchor,confirmed:true,thread_id:thread.id,comment_count:2,was_resolved:false,feedback:"ok"};
function fixture(overrides={}) {
  const writes=[], calls=[];
  const pr = {headRefOid:sha,baseRefOid:base_sha,number:7,state:"OPEN"};
  const host = {async gh(args,input) {
    calls.push(args);
    if (args[0] === "pr") return JSON.stringify({...pr,...(calls.length>1 && overrides.end)});
    assert.equal(args[2],"github.com");
    if (args[3]?.includes("files?")) return JSON.stringify([{filename:anchor.path,patch}]);
    assert.ok(args.includes("--input") && args.at(-1)==="-");
    const data = JSON.parse(input);
    if (data.query?.startsWith("query AdeThreadHistory")) {
      assert.equal(data.variables.thread,thread.id);
      const history = overrides.history ?? {totalCount:3,nodes:[{fullDatabaseId:"4200000017",updatedAt:"2026-01-01T12:00:00Z"}]};
      return JSON.stringify({data:{node:{...thread,repository:{nameWithOwner:"owner/repo"},pullRequest:pr,
        comments:typeof history === "function" ? history(data.variables.after) : history}}});
    }
    if (data.query?.startsWith("query AdeThreadPage")) {
      assert.equal(data.variables.thread,thread.id);
      return JSON.stringify({data:{node:{...thread,repository:{nameWithOwner:"owner/repo"},pullRequest:pr,
        comments:{totalCount:3,nodes:[{body:"last response"}]},...overrides.more}}});
    }
    if (data.query?.startsWith("query")) return JSON.stringify({data:{repository:{pullRequest:{...pr,...overrides.pr,
      reviewThreads:{nodes:[{...thread,...overrides.thread}],pageInfo:{hasNextPage:true,endCursor:"c2Vjb25k"}}}}}});
    writes.push({endpoint:args[5], data});
    if (overrides.fail) return "{}";
    if (data.query) return JSON.stringify({data:{resolveReviewThread:{thread:{id:thread.id,isResolved:true}}}});
    if (args[5].endsWith("/replies")) return JSON.stringify({id:19,in_reply_to_id:4200000015});
    return JSON.stringify({id:21,...data});
  }};
  return {writes, calls, run:(operation, params = {}) => pullRequest(host,{number:7,sha,operation,...params},"owner/repo","main",sha)};
}

test("diff line mapping honors both hunk counters, right-side context, no-newline marker and rejects damaged patches",()=>{
  assert.deepEqual(reviewLines(patch).map(r=>[r.side,r.line]),[
    [undefined,undefined],["RIGHT",30],["LEFT",11],["RIGHT",31],["RIGHT",32],
    [undefined,undefined],["LEFT",82],["RIGHT",99],
  ]);
  assert.deepEqual(reviewLines("@@ -2,2 +2 @@\n-one\n+two"),[]);
  assert.deepEqual(reviewLines("@@ -0,0 +1 @@\n+abc")[1],{line:1,side:"RIGHT",text:"+abc"});
});

test("GitHub line comments use the latest base and head, exact path and side and do not pass text in argv",async()=>{
  const {writes,calls,run}=fixture();
  const view = await run("prLines");
  assert.equal(view.base_sha,base_sha);
  assert.equal(view.files[0].rows[2].line,11);
  for (const item of [anchor,{...anchor,line:32,side:"RIGHT"}]) {
    const answer=await run("prLineComment",{...item,confirmed:true,feedback:"my feedback"});
    assert.equal(answer.comment_id,21);
    assert.deepEqual(writes.at(-1),{endpoint:"repos/owner/repo/pulls/7/comments",
      data:{commit_id:sha,path:anchor.path,side:item.side,line:item.line,body:"my feedback"}});
  }
  assert.doesNotMatch(JSON.stringify(calls),/my feedback/);
});

test("no write if the target, commit, side, line or confirmation is stale",async()=>{
  const {run,writes}=fixture();
  for (const extra of [{confirmed:false},{line:10},{side:"RIGHT"},{path:"other"},{base_sha:sha},{sha:base_sha},{page:0}])
    await assert.rejects(run("prLineComment",{...target,...extra}));
  assert.equal(writes.length,0);
  const drift=fixture({end:{headRefOid:"c".repeat(40)}});
  await assert.rejects(drift.run("prLineComment",target),/已更新/);
  assert.equal(drift.writes.length,0);
  await assert.rejects(pullRequest({}, {operation:"prLines",number:7,sha},"a/b","main",sha,"gitlab"),/仅支持/);
});

test("discussion reads preserve replies and old commit, reply is bound to root, state change needs a confirmation response",async()=>{
  const {run,writes}=fixture();
  const {threads,next}=await run("prThreads");
  assert.equal(next,"c2Vjb25k");
  assert.equal(threads[0].comments[1].body,"reply");
  assert.equal(threads[0].original_sha,"d".repeat(40));
  const verified = {...target, thread_revision:threads[0].revision};
  await run("prReply",verified);
  assert.deepEqual(writes[0],{endpoint:"repos/owner/repo/pulls/7/comments/4200000015/replies",data:{body:"ok"}});
  await run("prResolve",{...verified,resolve:true});
  assert.equal(writes[1].data.variables.id,thread.id);
  assert.match(writes[1].data.query,/resolveReviewThread/);
  const refused=fixture({fail:true});
  await assert.rejects(refused.run("prReply",verified),/不要重复/);
  assert.equal(refused.writes.length,1);
});

test("a changed thread cannot be silently reassigned or posted against",async()=>{
  const {threads} = await fixture().run("prThreads");
  const verified={...target,thread_revision:threads[0].revision};
  for(const overrides of [{thread:{id:"unrelated"}},{thread:{comments:{totalCount:2,nodes:[{body:"edited"},thread.comments.nodes[1]]}}},{thread:{isOutdated:true}},
    {thread:{line:19}},{thread:{isResolved:true}},{pr:{state:"CLOSED"}},{pr:{baseRefOid:sha}}]) {
    const {run,writes}=fixture(overrides);
    await assert.rejects(run("prReply",verified),/已更新/);
    assert.equal(writes.length,0);
  }
  const {run,writes}=fixture({thread:{viewerCanResolve:false}});
  await assert.rejects(run("prResolve",{...verified,resolve:true}),/权限/);
  await assert.rejects(run("prReply",{...verified,comment_count:1}),/已更新/);
  assert.equal(writes.length,0);
  const locked=fixture({thread:{viewerCanReply:false}});
  await assert.rejects(locked.run("prReply",verified),/无权/);
  assert.equal(locked.writes.length,0);
});

test("discussion pagination validates parent PR and repository and never posts a comment",async()=>{
  const page = {comments:{...thread.comments,totalCount:3,pageInfo:{hasNextPage:true,endCursor:"more"}}};
  const {run,writes}=fixture({thread:page});
  const {threads}=await run("prThreads");
  assert.equal(threads[0].next_comment,"more");
  const request={...target,comment_count:3,thread_revision:threads[0].revision,comment_cursor:"more"};
  const result=await run("prThreads",request);
  assert.equal(result.comments[0].body,"last response");
  assert.equal(result.next_comment,null);
  for (const more of [{id:"swapped"},{repository:{nameWithOwner:"other/repo"}},{pullRequest:{number:12}}])
    await assert.rejects(fixture({thread:page,more}).run("prThreads",request),/已更新/);
  await assert.rejects(run("prThreads",{...request,comment_cursor:"bad/cursor?"}),/无效/);
  assert.equal(writes.length,0);
});

test("editing a middle reply across pages blocks both writes even when count and last reply are unchanged",async()=>{
  const first={comments:{...thread.comments,totalCount:4,pageInfo:{hasNextPage:true,endCursor:"p2"}}};
  const pages=updatedAt=>after=>after==="p2"
    ? {totalCount:4,nodes:[{fullDatabaseId:"4700000017",updatedAt}],pageInfo:{hasNextPage:true,endCursor:"p3"}}
    : {totalCount:4,nodes:[{fullDatabaseId:"4700000018",updatedAt:"2026-01-01T12:03:00Z"}]};
  const initial=fixture({thread:first,history:pages("2026-01-01T12:00:00Z")});
  const view=(await initial.run("prThreads")).threads[0];
  const request={...target,comment_count:4,thread_revision:view.revision,resolve:true};
  await initial.run("prReply",request);
  assert.equal(initial.writes.length,1);
  for (const history of [pages("2026-01-01T12:05:00Z"),{totalCount:4,nodes:[]},
      {totalCount:4,nodes:[{fullDatabaseId:"47",updatedAt:"edited"}],pageInfo:{hasNextPage:true,endCursor:"p2"}}]) {
    const updated=fixture({thread:first,history});
    for (const op of ["prReply","prResolve"]) await assert.rejects(updated.run(op,request),/已更新/);
    assert.equal(updated.writes.length,0);
  }
});
