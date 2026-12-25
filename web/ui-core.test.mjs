import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deskPlan, combineTranscript, currentReport, draftPayload, fieldsFromTask, missingDraftFields, renderMarkdown, safeExternalUrl } from './ui-core.js';

test("the global queue tells each project when an earlier item is waiting for its original model", () => {
  const first = {id:"a", status:"queued", priority:2, queuedModel:"local/example"};
  const second = {id:"b", status:"queued", priority:0};
  const hints = modelKey => deskPlan([second, first], [], "", {modelKey}).hints;
  assert.match(hints("other/example").get("b"), /队首等待原模型 local\/example/);
  assert.doesNotMatch(hints("local/example").get("a"), /等待原模型/);
});

test("desk groups linked roots, separates same-name folders and retains global queue positions", () => {
  const task = (id, status, root, fields={}) => ({id,status,workspace:{projectRoot:root},...fields});
  const projects = [{id:"study",name:"研究"}];
  const tasks = [
    task("a","queued","a/docs",{projectId:"study",priority:1,report:{next:"过期的执行计划"}}),
    task("b","queued","b/docs",{priority:5}),
    task("c","decision","c/src",{projectId:"study",report:{next:"选用哪组数据？"}}),
    task("d","blocked","d/docs",{run:{stopUnconfirmed:true}}),
    task("e","ready","e/src",{deliverables:["文件：结果.xlsx"],report:{artifacts:[]}}),
    task("f","draft","f/src",{hidden:true}),
    task("g","done","a/docs",{projectId:"study"}),
  ];
  const plan = deskPlan(tasks,projects,"study");
  assert.deepEqual(plan.groups.map(g=>g.lead.id),["d","c","e","b"]);
  assert.deepEqual(plan.groups[1],{lead:tasks[2],waiting:1,active:1,done:1,project:projects[0],execution:tasks[0]});
  assert.equal(plan.outside,2);
  assert.deepEqual(plan.active.map(t=>t.id),["a"]);
  assert.equal(plan.hints.get("a"),"全局队列第 2 位 · 等待停止确认");
  assert.equal(plan.hints.get("c"),"选用哪组数据？");
  assert.match(plan.hints.get("e"),/结果.xlsx/);
  assert.equal(plan.held.id,"d");
  assert.equal(tasks[0].priority,1);
  assert.equal(tasks[0].report.next,"过期的执行计划");
});

// This is a narrow DOM-output fixture, not a browser or layout simulation.
class Element {
  constructor(tag) { this.tagName = tag; this.children = []; this.events = {}; }
  append(...nodes) { this.children.push(...nodes); }
  set textContent(value) { this.children = [String(value)]; }
  get textContent() { return this.children.map(child => typeof child === 'string' ? child : child.textContent).join(''); }
  addEventListener(type, handler) { this.events[type] = handler; }
  get all() { return [this, ...this.children.flatMap(child => typeof child === 'string' ? [] : child.all)]; }
}
const document = { createElement: tag => new Element(tag) };
const complete = { title: '阅读论文', objective: '总结指定论文', directory: 'D:\\ExampleProject', mode: 'read', acceptance: '每条结论给页码', deliverables: '对话摘要', steps: '阅读材料\n给出总结', checks: '', constraints: '', unresolved: '', selectedSkills: [] };

test('publication requires concrete steps, deliverables and acceptance, with no unresolved question', () => {
  assert.deepEqual(missingDraftFields(complete), []);
  assert.match(missingDraftFields({ ...complete, steps: '' }).join(' '), /执行步骤/);
  assert.match(missingDraftFields({ ...complete, deliverables: '', acceptance: '' }).join(' '), /交付内容.*验收条件/);
  assert.match(missingDraftFields({ ...complete, unresolved: '输出中文还是英文？' }).join(' '), /尚待讨论/);
  assert.match(missingDraftFields({ ...complete, checks: 'npm test' }).join(' '), /只读/);
  assert.match(missingDraftFields({ ...complete, steps: Array(13).fill('一个步骤').join('\n') }).join(' '), /最多 12/);
  assert.match(missingDraftFields({ ...complete, selectedSkills: [1, 2, 3, 4] }).join(' '), /最多选择 3/);
});

test('draft normalization keeps scope and selected skill identity, without flattening prose', () => {
  const task = { title: '  论文  ', objective: '第一段\n第二段', mode: 'write', workspace: { cwd: 'D:\\ExampleProject' }, steps: ['阅读', '验证'], selectedSkills: [{ id: 'one', path: '/one/SKILL.md', hash: 'abc', name: '阅读' }] };
  const fields = fieldsFromTask(task);
  const payload = draftPayload(fields);
  assert.equal(payload.title, '论文'); assert.equal(payload.objective, task.objective);
  assert.deepEqual(payload.steps, ['阅读', '验证']); assert.deepEqual(payload.selectedSkills, task.selectedSkills);
  assert.equal(fieldsFromTask(null, '/project').mode, 'read');
  assert.equal(fieldsFromTask(null, '/project').directory, '/project');
});

test("editing a title keeps multiline criteria and verification commands intact",()=>{
  const task={checks:["first &&\nsecond"],acceptance:["第一行\n补充条件","另一个条件"]};
  const fields=fieldsFromTask(task);
  fields.title="改标题";
  const saved=draftPayload(fields,task);
  assert.deepEqual(saved.checks,task.checks);
  assert.deepEqual(saved.acceptance,task.acceptance);
  fields.checks="new\nnext";
  assert.deepEqual(draftPayload(fields,task).checks,["new","next"]);
});

test('voice text appends to a draft and never replaces existing prose', () => {
  assert.equal(combineTranscript('原有文字', ' 转写内容 '), '原有文字\n转写内容');
  assert.equal(combineTranscript('原有文字\n', '转写'), '原有文字\n转写');
  assert.equal(combineTranscript('原有文字', ''), '原有文字');
  assert.equal(combineTranscript('', ' 转写 '), '转写');
});

test('old execution reports are hidden during a new run', () => {
  assert.equal(currentReport({ status: 'running', report: { summary: 'old' } }), null);
  assert.equal(currentReport({ status: 'queued', report: { summary: 'old' } }), null);
  assert.equal(currentReport({ status: 'ready', report: { summary: 'current' } }).summary, 'current');
});

test('unsafe URL schemes, credentials and raw HTML cannot become executable DOM', () => {
  for (const link of ['javascript:alert(1)', 'data:text/html,<script>', 'file:///private/file', '//example.com', 'https://user:password@example.com']) assert.equal(safeExternalUrl(link), null);
  const content = '<script>alert(1)</script>\n\n<img src=x onerror=alert(2)>\n\n[危险](javascript:alert) [安全](https://example.com/a?q=one)';
  const root = renderMarkdown(document, content);
  assert.equal(root.all.filter(node => ['script', 'img', 'iframe', 'style'].includes(node.tagName)).length, 0);
  assert.match(root.textContent, /<script>/);
  const links = root.all.filter(node => node.tagName === 'a');
  assert.equal(links.length, 1); assert.equal(links[0].href, 'https://example.com/a?q=one'); assert.equal(links[0].rel, 'noopener noreferrer');
});

test('Markdown headings, Windows paths in tables, quotes and literal code remain readable', () => {
  const content = '# 一级\n\n## 二级\n\n| 文件 | 结论 |\n| --- | --- |\n| `D:\\ExampleProject\\docs\\paper.md` | a \\| b |\n\n> 引文 <b>仍是文字</b>\n\n```js\nconst x = "<script>";\n```';
  let copied = '';
  const root = renderMarkdown(document, content, { onCopy: value => { copied = value; } });
  assert.equal(root.all.filter(node => node.tagName === 'h2').length, 1);
  assert.equal(root.all.filter(node => node.tagName === 'h3').length, 1);
  assert.equal(root.all.filter(node => node.tagName === 'table').length, 1);
  assert.match(root.textContent, /D:\\ExampleProject\\docs\\paper\.md/);
  assert.match(root.textContent, /a \| b/);
  assert.equal(root.all.filter(node => node.tagName === 'blockquote').length, 1);
  root.all.find(node => node.tagName === 'button').events.click();
  assert.equal(copied, 'const x = "<script>";');
  assert.equal(root.all.some(node => node.tagName === 'script'), false);
});

test('nested steps and their indented explanations remain under the correct parent item', () => {
  const root = renderMarkdown(document, '1. 阅读论文\n   - 核对方法\n     1. 找到实验条件\n     2. 标注页码\n   保留不确定性\n2. 实现代码');
  const list = root.children[0];
  assert.equal(list.tagName, 'ol'); assert.equal(list.children.length, 2);
  const first = list.children[0];
  assert.match(first.textContent, /阅读论文.*核对方法.*找到实验条件.*标注页码.*保留不确定性/s);
  assert.equal(first.all.filter(node => node.tagName === 'ol').length, 1);
  assert.equal(first.all.filter(node => node.tagName === 'ul').length, 1);
  assert.equal(list.children[1].textContent, '实现代码');
});

test('a fenced command stays inside its list step and its copy button copies the literal code', () => {
  let copied = '';
  const root = renderMarkdown(document, '1. 运行检查\n   ```bash\n   npm test\n\n   node --version\n   ```\n2. 审核结果', { onCopy: value => { copied = value; } });
  const list = root.children[0];
  assert.equal(list.tagName, 'ol'); assert.equal(list.children.length, 2);
  const command = list.children[0].all.find(node => node.tagName === 'pre');
  assert.ok(command); assert.equal(command.textContent, 'npm test\n\nnode --version');
  list.children[0].all.find(node => node.tagName === 'button').events.click(); assert.equal(copied, command.textContent);
  assert.equal(list.children[1].textContent, '审核结果');
});

test('blank lines preserve child lists and following prose belongs to the parent step', () => {
  const root = renderMarkdown(document, '1. 读取材料\n\n   - 方法\n\n   - 实验\n\n   保留不确定性\n\n2. 整理结果\n\n外部段落');
  const list = root.children[0];
  assert.equal(list.children.length, 2);
  const children = list.children[0].all.filter(node => node.tagName === 'ul');
  assert.equal(children.length, 1); assert.equal(children[0].children.length, 2);
  assert.match(list.children[0].textContent, /保留不确定性/);
  assert.equal(root.children[1].textContent, '外部段落');
});

test("required named files must match the retained run artifacts", async () => {
  const {needsReviewReason,missingDeliverableFiles} = await import("./task-rules.js");
  const task = {workspace:{cwd:"/work"},deliverables:["文字摘要","report.pdf","文件：材料/最终 报告.docx"],report:{artifacts:[],artifactStates:[]}};
  assert.deepEqual(missingDeliverableFiles(task),["report.pdf","材料/最终 报告.docx"]);
  assert.equal(needsReviewReason(task),true);
  task.report = {artifacts:["report.pdf","/work/材料/最终 报告.docx"],artifactStates:["external","saved"]};
  assert.deepEqual(missingDeliverableFiles(task),["report.pdf"]);
  task.report.artifactStates[0]="saved"; assert.equal(needsReviewReason(task),false);
  assert.equal(needsReviewReason({...task,deliverables:["在对话中给出摘要"],report:{artifacts:[]}}),false);
});
