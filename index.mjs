import z from '@deepseek-ai/schemastery';
import { createSessionBindings } from './lib/session-bindings.mjs';
import { installLazyTools } from './lib/lazy-tools.mjs';
import { projectTool } from './lib/project.mjs';
import { installationTool } from './lib/install-codergamester.mjs';
import { screenshotTool } from './lib/capture-window.mjs';
import { configurationTool } from './lib/configure-project.mjs';
import { installPackagedSkills } from './lib/packaged-skills.mjs';
export const name = 'dsh-unity-mcp';
export const inject = ['tools', 'agents', 'configEditor', 'attachments', 'skills'];
export const Config = z.object({
  projectPath: z.string().default('').description('Unity / Tuanjie 项目绝对路径 / Absolute project directory'),
  serverPath: z.string().default('').description('CoderGamester Server~/build/index.js 绝对路径；留空从项目发现 / Built server path; blank discovers in project'),
  host: z.string().default('').description('覆盖 Unity 主机；留空沿用项目设置 / Host override; blank uses project settings'),
  port: z.number().min(0).max(65535).step(1).default(0).description('覆盖 Unity 端口；0 沿用项目设置 / Port override; 0 uses project settings'),
  authTokenPath: z.string().default('').description('可选认证 token 文件绝对路径；不在配置中存 token / Optional absolute token file path'),
  toolCallTimeoutMs: z.number().min(1000).max(600000).step(1).default(120000).description('工具超时（毫秒） / Tool timeout (ms)')
});
export function apply(ctx, config) {
  const [skill, ...topics] = installPackagedSkills(ctx, new URL('./skills/', import.meta.url));
  const bindings = createSessionBindings(ctx, config);
  installLazyTools(ctx, { skill, topics, bindings, project: projectTool(ctx, bindings), setup: [installationTool(), configurationTool(ctx)], capture: screenshotTool(ctx) });
}
