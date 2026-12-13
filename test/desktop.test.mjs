import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { StateStore } from '../src/state.mjs';
import { DesktopMonitor } from '../src/desktop.mjs';

const projectA = process.platform === 'win32' ? 'D:\\a' : '/tmp/tg-desktop-projects/a';
const projectB = process.platform === 'win32' ? 'D:\\b' : '/tmp/tg-desktop-projects/b';
const listenerLocal = process.platform === 'win32' ? 'D:\\assistant\\.local' : '/tmp/tg-assistant/.local';

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'desktop-alert-'));
  const store = new StateStore(join(dir,'state.json')); store.data.owner={userId:1,chatId:1};
  const histories = new Map(); const sent=[]; const submitted=[];
  const tools={ async list(){return [...histories.values()].map(h=>({...h.thread,status:h.thread.status.type,kind:'codex',hostId:'local'}));},
    async poll(targets){return {polls:targets.map(t=>{const h=histories.get(t.threadId),cursor=JSON.stringify(h);return {thread:{id:t.threadId,status:h.thread.status},latestTurn:h.turns[0],cursor,changed:cursor!==t.afterCursor};})};},
    async read(id){return structuredClone(histories.get(id));}, async send(id,text,hostId){submitted.push({id,text,hostId});return {status:'sent'};} };
  const send=async(text,jobId,keyboard,onDelivered)=>{const message={message_id:sent.length+1};sent.push({text,message});onDelivered?.(message);return [message];};
  const monitor=new DesktopMonitor({tools,store,send,loadProjects:()=>[
    {id:'a',name:'A',roots:[projectA]},{id:'b',name:'B',roots:[projectB]}],loadEvents:()=>[],excludeThreadIds:()=>[],minimumScanMs:0});
  const put=(id,project,turn,status='completed',text='Finished')=>histories.set(id,{thread:{id,title:`Task ${id}`,cwd:project === 'a' ? projectA : projectB,updatedAt:Date.now(),status:{type:status==='inProgress'?'active':'idle'}},turns:[{
    id:turn,status,startedAt:Date.now()/1000+1,completedAt:status==='completed'?Date.now()/1000+2:null,
    items:[{type:'agentMessage',id:'item-'+turn,phase:'final_answer',text}]}]});
  return {dir,store,histories,sent,submitted,tools,monitor,put,cleanup(){rmSync(dir,{recursive:true,force:true});}};
}

test('an existing chat returns only its Telegram-requested reply when desktop status polling fails', async () => {
  const f = fixture();
  try {
    f.put('source', 'a', 'older');
    await f.monitor.reply({ threadId: 'source', hostId: 'local', projectId: 'a', kind: 'chat' }, 'Dry run', 701);
    f.tools.list = async () => { throw new Error('Desktop discovery unavailable'); };
    const original = f.tools.read;
    const reads = [];
    f.tools.read = async (id, host, options) => {
      reads.push({ id, host, options });
      return original(id);
    };
    const marker = f.store.data.desktopSubmissions['701'].requestMarker;
    const wrapped = `<codex_delegation>\n  <source_thread_id>sender</source_thread_id>\n  <input>\n${marker} in this conversation:\n\nDry run\n  </input>\n</codex_delegation>`;
    const target = f.histories.get('source');
    target.turns.unshift({ id: 'unrelated', status: 'completed', items: [
      { type: 'agentMessage', phase: 'final_answer', text: wrapped }
    ] });
    await f.monitor.scan();
    assert.equal(f.sent.length, 0);
    target.turns[1] = { id: 'requested', status: 'completed', items: [
      { type: 'functionCallOutput', namespace: 'codex_app', name: 'send_message_to_thread', output: { text: wrapped } },
      { type: 'agentMessage', phase: 'final_answer', text: 'Verified reply' }
    ] };
    await f.monitor.scan();
    await f.monitor.scan();
    assert.deepEqual(reads, Array(2).fill({ id: 'source', host: 'local', options: { turnLimit: 3, includeOutputs: true } }));
    assert.equal(f.sent.length, 1);
    assert.match(f.sent[0].text, /A · Task source[\s\S]*Verified reply/);
    assert.equal(f.store.data.desktopSubmissions['701'].resultTurnId, 'requested');
    assert.equal(f.store.data.desktopReplies['1'].direct, true);
    assert.equal(f.submitted.length, 1);
  } finally { f.cleanup(); }
});

test('a verified direct reply survives restart and pagination without switching to a newer turn', async () => {
  const f = fixture();
  try {
    f.put('source', 'a', 'older');
    await f.monitor.reply({ threadId: 'source', hostId: 'local', projectId: 'a', kind: 'chat' }, 'Check', 701);
    const request = f.store.data.desktopSubmissions['701'];
    f.put('source', 'a', 'requested', 'inProgress');
    const target = f.histories.get('source');
    target.turns[0].items = [{ type: 'userMessage', content: [{ type: 'text', text: request.requestMarker }] }];
    await f.monitor.scanRequestedReplies();
    assert.equal(request.resultTurnId, 'requested');
    target.turns[0] = { id: 'requested', nextItemCursor: 'earlier', status: 'completed', items: [
      { type: 'agentMessage', phase: 'final_answer', text: 'Original result' }
    ] };
    target.turns.unshift({ id: 'different', status: 'completed', items: [
      { type: 'userMessage', content: [{ type: 'text', text: request.requestMarker }] },
      { type: 'agentMessage', phase: 'final_answer', text: 'Wrong result' }
    ] });
    const store = new StateStore(f.store.file);
    const monitor = new DesktopMonitor({ tools: f.tools, store, send: f.monitor.send, loadProjects: () => [] });
    await monitor.scanRequestedReplies();
    await monitor.scanRequestedReplies();
    assert.equal(store.data.desktopSubmissions['701'].resultTurnId, 'requested');
    assert.ok(store.data.desktopSubmissions['701'].replyObservedAt);
    assert.equal(f.sent.length, 1);
    assert.match(f.sent[0].text, /Original result/);
  } finally { f.cleanup(); }
});

test('only a matching confirmed terminal receipt retires an out-of-window direct watch', async () => {
  const f = fixture();
  try {
    f.put('source', 'a', 'older');
    await f.monitor.reply({ threadId: 'source', hostId: 'local', projectId: 'a', kind: 'chat' }, 'Check', 701);
    const request = f.store.data.desktopSubmissions['701'];
    request.resultTurnId = 'out-of-window';
    const key = 'desktop:local:source:out-of-window:terminal';
    const item = f.monitor.inbox.observe(key, { source: 'desktop', kind: 'completion', label: 'Task', text: 'Ready',
      route: { threadId: 'source', turnId: request.resultTurnId } });
    item.delivery = f.store.data.notices[key] = 'delivered';
    let reads = 0;
    f.tools.read = async () => { reads++; return f.histories.get('source'); };
    await f.monitor.scanRequestedReplies();
    assert.equal(request.replyObservedAt, undefined);
    item.messageIds = [91];
    await f.monitor.scanRequestedReplies();
    assert.ok(request.replyObservedAt);
    assert.equal(reads, 1);
    assert.equal(f.sent.length, 0);
  } finally { f.cleanup(); }
});

test('direct desktop questions bypass a held discovery, once, before the final reply', async () => {
  const f = fixture();
  try {
    f.put('source', 'a', 'older');
    await f.monitor.reply({ threadId: 'source', hostId: 'local', projectId: 'a', kind: 'chat' }, 'Ask me', 702);
    const request = f.store.data.desktopSubmissions['702'];
    request.telegramReplyTo = 77;
    f.put('source', 'a', 'requested', 'inProgress', 'Fruit?\n- Pear\n- Apple');
    const turn = f.histories.get('source').turns[0];
    turn.items[0].id = 'call_fruit';
    const key = 'desktop:local:source:requested:question:call_fruit';
    const item = f.monitor.inbox.observe(key, { source: 'desktop', kind: 'input', label: 'A', text: 'Fruit?',
      route: { threadId: 'source', turnId: turn.id, questionItemId: 'call_fruit', direct: false } });
    item.delivery = f.store.data.notices[key] = 'held';
    turn.items.unshift({ type: 'functionCallOutput', namespace: 'codex_app', name: 'send_message_to_thread',
      output: { text: `<codex_delegation>\n<source_thread_id>sender</source_thread_id>\n<input>${request.requestMarker} in this conversation:</input></codex_delegation>` } });
    f.tools.list = async () => { throw new Error('Desktop discovery unavailable'); };
    await f.monitor.scan();
    await f.monitor.scan();
    assert.equal(f.sent.length, 1);
    assert.equal(item.route.direct, true);
    assert.equal(item.route.telegramReplyTo, 77);
    assert.deepEqual(item.choiceQuestions[0].options, ['Pear', 'Apple']);
    assert.equal(request.replyObservedAt, undefined);
    turn.status = 'completed';
    turn.items.push({ type: 'agentMessage', phase: 'final_answer', text: 'Received Apple' });
    await f.monitor.scan();
    assert.equal(f.sent.length, 2);
    assert.match(f.sent[1].text, /Received Apple/);
    assert.ok(request.replyObservedAt);
  } finally { f.cleanup(); }
});

test('desktop completion routes remain tied to original projects across restart and selection changes',async()=>{
  const f=fixture();try{
    f.put('desktop-a','a','a-1');f.put('desktop-b','b','b-1');
    await f.monitor.scan();assert.equal(f.sent.length,2);
    f.store.data.selectedProjectId='b';
    const restarted=new DesktopMonitor({tools:f.tools,store:new StateStore(f.store.file),send:async()=>[],loadProjects:()=>[],loadEvents:()=>[],excludeThreadIds:()=>[]});
    await restarted.reply(f.store.data.desktopReplies['1'],'Change A only',90);
    await restarted.reply(f.store.data.desktopReplies['2'],'Change B only',91);
    assert.equal(f.submitted[0].id,'desktop-a');assert.match(f.submitted[0].text,/Change A only/);
    assert.equal(f.submitted[1].id,'desktop-b');
    await f.monitor.scan();assert.equal(f.sent.length,2);
  }finally{f.cleanup();}
});

test('desktop image references stay in the original conversation and uncertain image replies never replay', async () => {
  const f = fixture(); try {
    f.put('source', 'a', 'turn'); await f.monitor.scan();
    f.store.data.selectedProjectId = 'b';
    await f.monitor.reply(f.store.data.desktopReplies['1'], 'Read this', 901, ['C:\\private\\photo.png']);
    assert.equal(f.submitted[0].id, 'source');
    assert.match(f.submitted[0].text, /image-reading tool/);
    assert.ok(f.submitted[0].text.includes(JSON.stringify('C:\\private\\photo.png')));
    await assert.rejects(f.monitor.reply(f.store.data.desktopReplies['1'], 'Read this', 901, ['C:\\private\\photo.png']), /already/);
    assert.equal(f.submitted.length, 1);
  } finally { f.cleanup(); }
});

test('old completed desktop history is baselined; running work and explicit questions notify when actionable',async()=>{
  const f=fixture();try{
    f.put('old','a','old-turn');f.histories.get('old').turns[0].startedAt=1;
    f.put('active','b','work','inProgress','');
    await f.monitor.scan();assert.equal(f.sent.length,0);
    f.put('active','b','work','completed','Done with B');
    await f.monitor.scan();assert.equal(f.sent.length,1);assert.match(f.sent[0].text,/Done with B/);
    f.put('question','a','ask','inProgress','Which option?');
    f.histories.get('question').turns[0].items[0]={type:'agentMessage',id:'ask-item',text:'Choose a color',phase:'commentary',delivery:'async',questions:[{title:'Which color?',options:['Red','Blue']}]};
    await f.monitor.scan();assert.equal(f.sent.length,2);assert.match(f.sent[1].text,/Which color/);
    await f.monitor.reply(f.store.data.desktopReplies['2'],'Blue',95);assert.equal(f.submitted.at(-1).id,'question');
  }finally{f.cleanup();}
});

test('uncertain notification/submission outcomes are never replayed and keep confirmed chunk routes',async()=>{
  const f=fixture();try{
    f.put('a','a','t');
    f.monitor.send=async(text,jobId,keyboard,onDelivered)=>{onDelivered({message_id:800});throw new Error('later chunk unknown');};
    await f.monitor.scan();assert.equal(f.store.data.desktopReplies['800'].threadId,'a');
    await f.monitor.scan();assert.equal(Object.keys(f.store.data.desktopReplies).length,1);
    f.tools.send=async()=>{f.submitted.push('attempt');throw new Error('unknown');};
    await assert.rejects(f.monitor.reply(f.store.data.desktopReplies['800'],'Continue',96),/unknown/);
    await assert.rejects(f.monitor.reply(f.store.data.desktopReplies['800'],'Continue',96),/already|inspect|unknown/);
    assert.equal(f.submitted.length,1);
  }finally{f.cleanup();}
});

test('native waiting state alerts never turn a free-text reply into a permission approval',async()=>{
  const f=fixture();try{
    f.put('approval','a','waiting','inProgress','');
    f.histories.get('approval').thread.status={type:'active',activeFlags:['waitingOnApproval']};
    await f.monitor.scan();assert.equal(f.sent.length,1);assert.match(f.sent[0].text,/approval/i);
    await f.monitor.reply(f.store.data.desktopReplies['1'],'Stop that action',99);
    assert.equal(f.submitted[0].id,'approval');assert.match(f.submitted[0].text,/Stop that action/);
    assert.match(f.sent[0].text,/desktop|Codex/i);
  }finally{f.cleanup();}
});

test('a new lifecycle event does not broadcast older completed turns from that conversation',async()=>{
  const f=fixture();try{
    f.put('a','a','old');f.histories.get('a').turns[0].startedAt=1;
    f.monitor.loadEvents=()=>[{id:'new-event',sessionId:'a',turnId:'different-current-turn',receivedAt:new Date(Date.now()+1000).toISOString()}];
    await f.monitor.scan();assert.equal(f.sent.length,0);
  }finally{f.cleanup();}
});

test('a completed turn containing an explicit unanswered async question notifies as input',async()=>{
  const f=fixture();try{
    f.put('a','a','ask','completed','');
    f.histories.get('a').turns[0].items=[{type:'agentMessage',id:'question',text:'Pick one',phase:'commentary',delivery:'async',questions:[{title:'Red or Blue?',options:['Red','Blue']}]}];
    await f.monitor.scan();assert.equal(f.sent.length,1);assert.match(f.sent[0].text,/needs your input/);
  }finally{f.cleanup();}
});

test('an answered async question cannot send earlier final text as a new notification', async () => {
  const f = fixture();
  try {
    f.put('a', 'a', 'turn', 'completed', 'Earlier context that should not be resent.');
    const turn = f.histories.get('a').turns[0];
    turn.items.push({ type: 'agentMessage', id: 'call_confirm', phase: 'final_answer', text: 'Which color?' });
    await f.monitor.scan();
    assert.equal(f.sent.length, 1);
    const question = f.monitor.inbox.list()[0];
    assert.equal(question.kind, 'input');

    turn.items.push({ type: 'agentMessage', id: 'msg_while_waiting', phase: 'final_answer', text: 'Older progress while waiting.' },
      { type: 'userMessage', content: [{ type: 'text', text:
      '<send_user_message_question_reply>' +
      JSON.stringify([{ questionItemId: JSON.stringify(['request_user_input_async', 'call_confirm', 0]),
        question: 'Which color?', answer: 'Blue' }]) + '</send_user_message_question_reply>' }] });
    f.histories.get('a').thread.updatedAt++;
    await f.monitor.scan();
    assert.equal(question.status, 'resolved');
    assert.equal(f.sent.length, 1);

    turn.items.push({ type: 'agentMessage', id: 'msg_fresh', phase: 'final_answer', text: 'Blue is applied.' });
    f.histories.get('a').thread.updatedAt++;
    await f.monitor.scan();
    assert.equal(f.sent.length, 2);
    assert.match(f.sent[1].text, /Blue is applied/);
    assert.doesNotMatch(f.sent[1].text, /Earlier context|Older progress/);
  } finally { f.cleanup(); }
});

test('delayed results stay quiet after a Codex reply and still deliver across automation or another Telegram request', async () => {
  for (const followUp of ['codex', 'automation', 'telegram', 'later-request', 'missing-timestamp', 'structured', 'other-question', 'unanswered']) {
    const f = fixture();
    try {
      f.put('source', 'a', 'requested');
      await f.monitor.reply({ threadId: 'source', hostId: 'local', projectId: 'a', kind: 'chat' }, 'Check this', 702);
      const submission = f.store.data.desktopSubmissions['702'];
      const history = f.histories.get('source');
      const result = history.turns[0];
      result.items.unshift({ type: 'userMessage', content: [{ type: 'text', text: submission.requestMarker }] });
      history.turns.unshift({ id: 'automation', status: 'completed', startedAt: result.completedAt + 2,
        items: [{ type: 'userMessage', content: [{ type: 'text', text: '<automation_context>Routine update</automation_context>' }] }] });
      if (['codex', 'telegram', 'later-request', 'missing-timestamp'].includes(followUp)) {
        const content = followUp === 'codex' ? [{ type: 'image' }] :
          [{ type: 'text', text: 'Owner replied in Telegram [request 703] in this conversation:\n\nA new request.' }];
        history.turns.splice(1, 0, { id: 'follow-up', status: 'completed',
          ...(followUp === 'missing-timestamp' ? {} : { startedAt: result.completedAt + 1 }),
          items: [{ type: 'userMessage', content }] });
      }
      if (['later-request', 'missing-timestamp'].includes(followUp)) {
        history.turns[0].items = [{ type: 'userMessage', content: [{ type: 'text', text: 'Thanks for the second result.' }] }];
      }
      if (['structured', 'other-question'].includes(followUp)) {
        result.items.splice(1, 0, { type: 'agentMessage', id: 'call_confirm', phase: 'final_answer', text: 'Which color?' });
        const call = followUp === 'structured' ? 'call_confirm' : 'call_other';
        history.turns[0].items = [{ type: 'userMessage', content: [{ type: 'text', text:
          '<send_user_message_question_reply>' + JSON.stringify([
            { questionItemId: JSON.stringify(['request_user_input_async', call, 0]), question: 'Which color?', answer: 'Blue' }
          ]) + '</send_user_message_question_reply>' }] }];
      }
      if (followUp === 'unanswered') {
        result.items.push({ type: 'agentMessage', id: 'call_next', phase: 'final_answer', text: 'Should I continue?' });
      }
      if (followUp !== 'later-request') {
        f.tools.list = async () => { throw new Error('Test the direct reply watcher independently'); };
      } else {
        const read = f.tools.read;
        f.tools.read = async (id, host, options) => {
          const data = await read(id, host);
          return { ...data, turns: data.turns.slice(0, options.turnLimit) };
        };
      }
      await f.monitor.scan();
      await f.monitor.scan();
      assert.equal(submission.resultTurnId, result.id);
      const responded = ['codex', 'structured'].includes(followUp);
      assert.equal(f.sent.length, responded ? 0 : 1, followUp);
      if (!responded) assert.match(f.sent[0].text, /Finished$/, followUp);
      assert.ok(submission.replyObservedAt, followUp);
      const item = Object.values(f.monitor.inbox.data.items).find(item => item.route.turnId === result.id);
      assert.equal(item.status, responded ? 'resolved' : 'open');
    } finally { f.cleanup(); }
  }
});

test('the regular monitor closes a delivered direct result after a proven same-chat follow-up', async () => {
  const f = fixture();
  try {
    f.put('source', 'a', 'requested');
    await f.monitor.reply({ threadId: 'source', hostId: 'local', projectId: 'a', kind: 'chat' }, 'Check this', 704);
    const submission = f.store.data.desktopSubmissions['704'];
    const history = f.histories.get('source');
    const result = history.turns[0];
    result.items.unshift({ type: 'userMessage', content: [{ type: 'text', text: submission.requestMarker }] });
    const read = f.tools.read;
    f.tools.read = async (id, host, options) => {
      const data = await read(id, host);
      return { ...data, turns: data.turns.slice(0, options.turnLimit) };
    };
    await f.monitor.scan();
    const [item] = f.monitor.inbox.list('updates');
    assert.ok(item.route.direct);
    assert.equal(f.sent.length, 1);

    history.thread.updatedAt++;
    history.turns.unshift({ id: 'codex-follow-up', status: 'inProgress', startedAt: result.completedAt + 1,
      items: [{ type: 'userMessage', content: [{ type: 'text', text: 'Thanks, continue.' }] }] });
    await f.monitor.scan();
    assert.equal(item.status, 'resolved');
    assert.equal(item.continuedByTurnId, 'codex-follow-up');
    assert.equal(f.sent.length, 1);
  } finally { f.cleanup(); }
});

test('old completed questions are baselined and successive native approvals in one turn each notify',async()=>{
  const f=fixture();try{
    f.put('old','a','old','completed','');f.histories.get('old').turns[0].startedAt=1;
    f.histories.get('old').turns[0].items=[{type:'agentMessage',id:'old-q',questions:[{title:'Old question'}],delivery:'async'}];
    f.put('active','b','same-turn','inProgress','');
    f.histories.get('active').thread.status={type:'active',activeFlags:['waitingOnApproval']};
    let events=[{id:'approval-1',event:'PermissionRequest',sessionId:'active',turnId:'same-turn',receivedAt:new Date(Date.now()+1000).toISOString()}];
    f.monitor.loadEvents=()=>events;
    await f.monitor.scan();assert.equal(f.sent.length,1);
    await f.monitor.scan();assert.equal(f.sent.length,1);
    events=[...events,{id:'approval-2',event:'PermissionRequest',sessionId:'active',turnId:'same-turn',receivedAt:new Date(Date.now()+2000).toISOString()}];
    await f.monitor.scan();assert.equal(f.sent.length,2);
  }finally{f.cleanup();}
});

test('a newly completed conversational question is an input alert tied to that exact chat',async()=>{
  const f=fixture();try{
    f.put('a','a','question','completed','Which color should I use, red or blue?');
    await f.monitor.scan();assert.equal(f.sent.length,1);assert.match(f.sent[0].text,/question|input/i);
    assert.equal(f.store.data.desktopReplies['1'].kind,'input');
  }finally{f.cleanup();}
});

test('historical async questions never suppress a later completion or failure in the same turn',async()=>{
  for(const status of ['completed','failed']){
    const f=fixture();try{
      f.put('a','a','turn','inProgress','');
      const turn=f.histories.get('a').turns[0];
      turn.items=[{type:'agentMessage',id:'old-q',phase:'commentary',delivery:'async',questions:[{title:'Which option?'}]}];
      await f.monitor.scan();assert.equal(f.sent.length,1);
      turn.status=status;turn.completedAt=Date.now()/1000;
      f.histories.get('a').thread.status={type:'idle'};
      if(status==='completed')turn.items.push({type:'agentMessage',id:'final',phase:'final_answer',text:'Finished after the question'});
      await f.monitor.scan();assert.equal(f.sent.length,2);
      assert.match(f.sent[1].text,status==='completed'?/Finished after the question/:/failed/);
    }finally{f.cleanup();}
  }
});

test('an earlier async question cannot hide a later native approval or input form',async()=>{
  for(const flag of ['waitingOnApproval','waitingOnUserInput']){
    const f=fixture();try{
      f.put('a','a','turn','inProgress','');
      f.histories.get('a').turns[0].items=[{type:'agentMessage',id:'earlier-question',phase:'commentary',delivery:'async',questions:[{title:'Previous question?'}]}];
      await f.monitor.scan();assert.equal(f.sent.length,1);
      f.histories.get('a').thread.status={type:'active',activeFlags:[flag]};
      await f.monitor.scan();assert.equal(f.sent.length,2);
      await f.monitor.scan();assert.equal(f.sent.length,2);
    }finally{f.cleanup();}
  }
});

test('desktop-flattened async questions alert while an existing turn keeps working', async () => {
  const f = fixture(); try {
    f.put('sample-app', 'a', 'existing', 'inProgress', 'Continuing local analysis');
    const turn = f.histories.get('sample-app').turns[0];
    turn.startedAt = 1; // Existing conversations and turns predate notification setup.
    turn.items = [
      { type: 'agentMessage', id: 'call_cloudflare', phase: 'final_answer', text: 'Please complete the Cloudflare check in the existing browser. I will continue local analysis meanwhile.' },
      { type: 'agentMessage', id: 'msg_progress', phase: 'commentary', text: 'Local tests are still running.' }
    ];
    await f.monitor.scan();
    assert.equal(f.sent.length, 1);
    assert.match(f.sent[0].text, /needs your input/);
    assert.match(f.sent[0].text, /Cloudflare/);
    assert.equal(f.store.data.desktopReplies['1'].threadId, 'sample-app');
    await f.monitor.scan(); assert.equal(f.sent.length, 1);
    await f.monitor.reply(f.store.data.desktopReplies['1'], 'Done', 902);
    assert.equal(f.submitted[0].id, 'sample-app');
  } finally { f.cleanup(); }
});

test('answered flattened questions and ordinary ongoing final messages do not become input alerts', async () => {
  const f = fixture(); try {
    f.put('a', 'a', 'ongoing', 'inProgress', 'A regular milestone result');
    const turn = f.histories.get('a').turns[0];
    turn.items.unshift({ type: 'agentMessage', id: 'call_answered', phase: 'final_answer', text: 'Please complete the check.' });
    turn.items.push({ type: 'userMessage', id: 'answer', content: [{ type: 'text', text: '<send_user_message_question_reply>\n' +
      JSON.stringify([{ questionItemId: JSON.stringify(['request_user_input_async', 'call_answered', 0]), question: 'Please complete the check.', answer: 'Done' }]) +
      '\n</send_user_message_question_reply>' }] });
    await f.monitor.scan(); assert.equal(f.sent.length, 0);
  } finally { f.cleanup(); }
});

test('answering one question cannot hide remaining structured or flattened prompts in the same async call', async () => {
  for (const structured of [false, true]) {
    const f = fixture(); try {
      f.put('a', 'a', 'ongoing', 'inProgress', '');
      const turn = f.histories.get('a').turns[0];
      turn.items = [{ type: 'agentMessage', id: 'call_multi', phase: 'final_answer', text: 'Which branch?\n\nWhich region?',
        ...(structured ? { delivery: 'async', questions: [{ title: 'Which branch?' }, { title: 'Which region?' }] } : {}) },
        { type: 'userMessage', id: 'partial-answer', content: [{ type: 'text', text: '<send_user_message_question_reply>\n' +
          JSON.stringify([{ questionItemId: JSON.stringify(['request_user_input_async', 'call_multi', 0]), question: 'Which branch?', answer: 'Main' }]) +
          '\n</send_user_message_question_reply>' }] }];
      await f.monitor.scan();
      assert.equal(f.sent.length, 1);
      assert.match(f.sent[0].text, /Which region/);
    } finally { f.cleanup(); }
  }
});

test('private listener validation folders are excluded without hiding real project conversations', async () => {
  const f = fixture(); try {
    f.monitor.excludeRoots = [listenerLocal];
    f.put('test-run', 'a', 'test-turn');
    f.histories.get('test-run').thread.cwd = join(listenerLocal, 'image-smoke-123');
    f.put('real-project', 'b', 'real-turn');
    await f.monitor.scan();
    assert.equal(f.sent.length, 1);
    assert.equal(f.store.data.desktopReplies['1'].threadId, 'real-project');
  } finally { f.cleanup(); }
});
