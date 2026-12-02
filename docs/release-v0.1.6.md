# Unity MCP 0.1.6

- Windows 工程清单现在以 CIM 创建时间交叉核对进程完整启动时间，避免时间精度截断导致编辑器实例识别错误。
- 过滤 Cowork Hub RPC 子进程时，同时核对已知可执行文件路径和精确命令行，不再仅凭进程名误排除编辑器。
- 插件版本及 README 安装示例更新为 `0.1.6`。

## 验证

- `npm test`：65 项通过。
- `npm run check`：通过。
- `npm run pack:check`：确认打包为 `dsh-unity-mcp@0.1.6`。
