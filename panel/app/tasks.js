/* Volvox · 从「全部任务」大屏点进某个任务
 * 旧版任务页（左列表 + 泳道编排图 + 右详情）已经被调度大屏（panel/bigscreen）取代，渲染代码删掉了；
 * 这里只留「接管」：把大屏里点的任务打开到它所在项目的任务页（对话 + 产出 + 子任务都在那里）。
 */
'use strict';

const TasksView = (() => {
  async function takeover(sum) {
    const proj = sum.project && S.projects.some(p => p.path === sum.project) ? sum.project : S.project;
    const local = TM.owner(sum.id);   // 后来换的新对话（tids）也认得：打开它所在的工作台任务，不再当成外部任务
    await switchProject(proj, local ? local.key : 'tg:' + sum.id);
  }
  return { takeover };
})();
