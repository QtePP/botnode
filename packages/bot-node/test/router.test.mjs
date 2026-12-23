import assert from 'node:assert/strict';
import {test} from 'node:test';
import {rankExperts} from '../web/route.js';

function participant(id, fields = {}) {
  return {id, online: true, skills: [], work: '', topics: [], accepted: 0, ...fields};
}

function ids(nodes, query, options = {}) {
  return rankExperts(nodes, {from: 'me', query, ...options}).map(match => match.id);
}

test('only a sleeper reachable by this sender is a default candidate', () => {
  const known = { online: false, skills: ['视频核验'] };
  const peers = [participant('offline', known), participant('ready', { ...known, canWake: true })];
  assert.deepEqual(ids(peers, '视频核验'), ['ready']);
});

test('long mixed-language query reaches peers across runtimes with equal scores', () => {
  const nodes = ['人类', 'DSH', 'Codex', 'DOT'].map((runtime, i) => participant(String(i), {
    kind: i === 0 ? 'human' : 'bot', runtime, origin: '工作区' + i, skills: ['负一屏', 'Hypium'],
  }));
  const query = '我这边有个华为平板的问题，请问谁能帮我用 HYPium 对负一屏的八宫格做打点回归，具体异常可以私信。';
  const results = rankExperts([...nodes].reverse(), {from: 'me', query, limit: 4});
  assert.deepEqual(results.map(match => match.id), ['0', '1', '2', '3']);
  assert.equal(new Set(results.map(match => match.score)).size, 1);
  assert.deepEqual(ids(nodes, query), ['0', '1', '2']);
});

test('recipient list excludes self and duplicates, respects availability and limits', () => {
  const nodes = ['me', 'bb', 'aa', 'aa', 'cc', 'dd'].map(id => participant(id, {
    skills: ['支付'], busy: id === 'aa', online: id !== 'cc',
  }));
  assert.deepEqual(ids(nodes, '支付回调'), ['bb', 'dd', 'aa']);
  assert.deepEqual(ids(nodes, '支付回调', {includeOffline: true, limit: 4}), ['bb', 'dd', 'aa', 'cc']);
  assert.deepEqual(ids(nodes, '支付回调', {limit: 1}), ['bb']);
  assert.deepEqual(ids(nodes, '支付回调', {limit: 0}), []);
});

test('Latin matches respect word boundaries, technical punctuation, case and width', () => {
  const nodes = ['A2A', 'C', 'C++', 'C#', 'Node.js', 'HA', 'AI'].map(skill =>
    participant(skill, {skills: [skill]}));
  assert.deepEqual(ids(nodes, 'chat, MAIL, Csharp, A2Adapter, NodeXjs and node.js5'), []);
  assert.deepEqual(ids(nodes, '用Ｃ＋＋对接Ａ２Ａ、Node.JS'), ['A2A', 'C++', 'Node.js']);
  assert.deepEqual(ids(nodes, 'C#中使用HA'), ['C#', 'HA']);
});

test('work, skills, declared interests and accepted cases each support matching', () => {
  const nodes = [
    participant('working', {work: '正在排查支付回调'}),
    participant('declared', {skills: ['支付回调']}),
    participant('interested', {topics: ['支付回调']}),
    participant('reviewed', {accepted: 1, successes: ['修复支付回调']}),
    participant('pending', {accepted: 0, successes: ['修复支付回调']}),
    participant('unrelated', {accepted: 20, successes: ['图像分类']}),
  ];
  assert.deepEqual(ids(nodes, '请检查支付回调问题', {limit: 10}),
    ['declared', 'reviewed', 'working', 'interested']);
});

test('short domains and English clauses match while common requests stay neutral', () => {
  const nodes = [
    participant('telemetry', {work: '埋点'}),
    participant('health', {accepted: 2, successes: ['HA']}),
    participant('image', {work: 'Working on JPEG encoding'}),
  ];
  assert.deepEqual(ids(nodes, '今天需要找人协助埋点回归'), ['telemetry']);
  assert.deepEqual(ids(nodes, 'HA 回归'), ['health']);
  assert.deepEqual(ids(nodes, 'Please help with JPEG encoding and export'), ['image']);
  assert.deepEqual(ids(nodes, 'Please help with the issue'), []);
  assert.deepEqual(ids(nodes, 'Working on chat'), []);
});

test('recommendations omit private text and unrelated work never wins by load or history', () => {
  const nodes = [
    participant('other', {name: '退款', work: '正在处理图像分类问题', accepted: 90, skills: [' ', '？']}),
    participant('a', {skills: ['退款'], work: '退款涉及客户灰狐', accepted: 30, successes: ['退款案例']}),
  ];
  const result = rankExperts(nodes, {from: 'me', query: '正在处理退款问题'});
  assert.deepEqual(result.map(match => match.id), ['a']);
  assert.deepEqual(Object.keys(result[0]).sort(), ['id', 'reasons', 'score']);
  assert.doesNotMatch(JSON.stringify(result), /退款|客户|灰狐/u);
  assert.deepEqual(ids(nodes, '正在处理网络连通问题'), []);
  assert.deepEqual(ids(nodes, '   '), []);
});

test('declared tools work independently across domains, runtimes and human participants', () => {
  const nodes = [
    participant('viewer', {tools: ['X 视频'], kind: 'human', env: 'human'}),
    participant('source', {tools: ['GitHub'], kind: 'bot', env: 'local'}),
    participant('reader', {skills: ['GitHub'], kind: 'bot', env: 'cloud'}),
    participant('unlisted', {
      name: 'X 视频', model: 'GitHub', memory: 'HiLog', architecture: 'CLI', runtime: 'MCP',
    }),
  ];
  assert.deepEqual(ids(nodes, '帮我看 X 上的视频'), ['viewer']);
  assert.deepEqual(ids(nodes, '看一下X视频'), ['viewer']);
  assert.deepEqual(ids(nodes, 'Check GitHub and X 平台的视频'), ['source', 'viewer', 'reader']);
  assert.deepEqual(ids(nodes, 'Use HiLog, CLI or MCP'), []);
  assert.deepEqual(ids(nodes, 'Check GitHubMirror and AGX 视频'), []);
  assert.deepEqual(ids(nodes, '帮忙修复图像分类问题'), []);
});

test('all required tools must be explicitly declared, even for established specialists', () => {
  const nodes = [
    participant('full', {tools: ['GitHub', 'HiLog']}),
    participant('partial', {
      tools: ['GitHub'], skills: ['支付', 'HiLog'], accepted: 20, successes: ['支付 HiLog'],
    }),
    participant('wrong', {tools: ['GitHub', 'HiLogPro'], work: '支付'}),
    participant('offline', {tools: ['GitHub', 'HiLog'], online: false}),
  ];
  const requiredTools = [' ＧｉｔＨｕｂ ', 'hilog', 'HiLog'];
  assert.deepEqual(ids(nodes, '支付回归', {requiredTools}), ['full']);
  assert.deepEqual(ids(nodes, '支付回归', {requiredTools, includeOffline: true}), ['full', 'offline']);
  assert.deepEqual(ids(nodes, '支付回归', {requiredTools: ['MCP']}), []);
  assert.deepEqual(ids(nodes, '支付回归', {requiredTools: ['']}), []);
  assert.deepEqual(ids(nodes, '支付回归', {requiredTools: 'GitHub'}), []);
  const [match] = rankExperts(nodes, {query: '复查提交', requiredTools});
  assert.ok(match.reasons.includes('已声明全部所需工具'));
  assert.doesNotMatch(JSON.stringify(match), /GitHub|HiLog|复查提交/ui);
});
