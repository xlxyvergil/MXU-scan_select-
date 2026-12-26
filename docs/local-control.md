# Windows 本机控制接口（开发预览）

已打开的 MXU 通过 Windows 命名管道接受本机请求，由桌面主窗口处理。无需启用 Web 服务。MaaFGO 的 `agent/maafgo_mcp.py` 负责 MCP stdio，MXU 负责授权、预览、确认和实际调度。

## 玩家版配对

Windows 版项目 `MaaFgo` 在「设置 → AI 助手」提供本机接入。安装目录需同时具有 `MaaFgo.exe`、`python/python.exe` 和 `agent/maafgo_mcp.py`。默认不开管道。选择一个标签页后点「开启并生成配置」，按需复制 Codex TOML 或 Claude JSON。默认只读。要允许申请启停，请在开启前勾选「允许请求运行」。

配置中含本次进程 PID 和随机密钥。只在可信客户端本机使用，不要粘贴到聊天或提交到仓库。持有同一配置的多个客户端共享同一个授权和去重记录。撤销、重载主窗口或关闭程序会使旧配置失效。已提交的任务不会因撤销授权而停止。

### 玩家管道协议

下表是服务与 MXU 之间的内部命令。每条请求含 `version: 1`、`requestId`、`command` 和 `token`。密钥为 32 字节随机值的小写十六进制编码，Rust 后端只保存其摘要，不向主窗口转发请求里的密钥。Python 核对管道服务端 PID 与安装路径后才发送命令。管道仅允许本机当前 Windows 用户。授权边界以可信的安装目录和桌面主窗口为前提。

| MCP 工具 | 管道请求 | 权限与处理 |
| --- | --- | --- |
| `get_context` | `context` | 只读，仅返回获授权的单个标签和当前会话信息 |
| `inspect_mxu_task` | `inspect` + `instanceId` + `catalog` | 只读。传空对象列出兼容任务，加 `task` 查选项和父项条件，再加 `option` 查候选。支持 `query`、`page` 和 `pageSize`，从第 1 页开始，每页 1～50 项 |
| `preview_run` | `preview` + `instanceId` + 可选 `tasks` | 省略任务列表时使用原队列。传入时预览临时队列。只读可看摘要。有执行权限且队列通过检查时生成 120 秒有效的 `planId`，最多保留 32 个待用预览 |
| `start_run` | `start` + `planId` | 需要运行权限和新的 `requestId`。仅从本机计划中获取目标。首次受理返回 `awaiting_confirmation` 和 `runId`，同一请求重试返回同一记录 |
| `get_run` | `get_run` + `runId` | 只查本次运行授权下的记录，`currentBattle` 仅表示收到进入该场的提示 |
| `stop_run` | `stop` + `runId` | 取消待确认请求、阻止尚未提交的工作或停止对应运行 |

### 编排与执行

使用授权标签的控制器、区服及项目目录，提供「添加任务」中可用的项目与内置任务。隐藏的旧版 Webhook 不出现在新建队列的目录中。目录支持中文显示名、嵌套选项及本机扫描候选。优先使用目录返回的完整名称与选项键。扫描候选返回别名，密码字段标为 `localOnly`。MCP 客户端使用 `instance_id`、`page_size` 等蛇形字段，Python 将查询条件封装为管道的 `catalog`。

临时队列的 `tasks` 是 1～100 项有序列表，同一任务可以出现多次。每项只接受 `name` 和可选 `options`。单选用候选名，多选用候选名数组，开关用布尔值，单输入用字符串或数值，多输入用按输入名索引的对象。省略时沿用项目默认值。存在未知名称、歧义、未启用的子选项或不合法的输入时整份草稿失败。示例为管道请求中 `tasks` 的值。

```json
[
  {
    "name": "芥雏子学姐连续代打",
    "options": {
      "原生自动战斗次数": 10,
      "吃苹果": "gold",
      "原生自动战斗是否使用茶壶": "No",
      "满羁绊自动喂梦火": false
    }
  },
  { "name": "截图" }
]
```

1. 预览不创建标签。授权页可以没有任务。临时队列沿用选定设备、区服和全局设置，不复制原任务、前置动作及定时计划。若省略 `tasks`，预览和执行均使用原页，计入「仅运行一次」的任务。启用额外前置动作的原页只能预览。
2. 每个计划最多启动一次。只有玩家在桌面可确认，最多等待 60 秒且不能超过预览期限。确认时核对区服、设备、任务顺序、消耗和系统操作。包含彩苹果、付费抽取、贩卖、喂梦火、运行程序、结束进程或关机的任务均可申请运行。风险提示仅供辅助，需检查默认选项及程序参数。确认时复核来源配置，提交前再复核实际执行标签。不能通过管道代替玩家确认或在启动时追加参数。
3. 临时队列获准后才新建标签，不写入启动配置。返回的 `instanceId` 是授权标签，`executionInstanceId` 是实际执行标签。两者共用一个运行 ID，历史归属实际执行标签。同一设备有其他任务时拒绝启动。
4. 返回摘要时隐藏密码、自由文本和所选本地文件值。原始日志、设备地址和截图留在本机。停止后轮询至终态，实际结算场数未知时不要推断。

### Windows 发布检查

桌面配对命令的返回值带有固定的 ASCII 能力标识 `maafgo-mcp:pipe-v1:catalog-v1`。MaaFGO 在复制并重命名 EXE 后使用 `tools/verify_mxu_mcp.py` 检查此标识、实际随包解释器、正常 Agent 入口、MCP 握手、六个工具及离线预览。协议出现不兼容变更时需要同时更新两个仓库的能力标识和验证用例。打包检查不代替玩家在桌面上的实际配对。

实机验收使用全新解压目录和唯一的测试设备。让玩家在「设置 → AI 助手」选择已保存设备和区服的标签页，勾选「允许请求运行」后配对。使用 `get_context` 返回的标签 ID，查询「截图」后预览 `[{"name":"截图"}]` 临时队列。申请运行时只传短期计划和唯一请求 ID。先确认状态为 `awaiting_confirmation`，待玩家在桌面批准后按 `runId` 查询终态。核对实际执行标签的历史记录、`debug/screencap` 下新增的本机 PNG 以及原页配置。结束后撤销授权。不要把密钥、配置片段或游戏截图写入测试报告。

## 独立开发探针

`MaaFgo.exe` 忽略以下开发环境变量。使用独立的 `control_fixture.exe` 测试第一阶段接口。开发探针没有令牌和预览功能，不能用于玩家配对。

默认不开管道。仅在启动**独立测试副本**时为子进程设置下面的环境变量，退出后权限失效。不要写进系统环境变量。启动前关闭测试副本的自动执行和定时策略，确保启动的是新进程。重复启动同一安装目录可能只唤醒已有窗口。

| 子进程环境 | 作用 |
| --- | --- |
| 不设或值无效 | 关闭接口 |
| `MXU_LOCAL_CONTROL=read` | 仅允许查询项目、标签名称与 ID、资源名称、连接及忙闲状态 |
| `MXU_LOCAL_CONTROL=run:fixture-b` 且 `MXU_LOCAL_CONTROL_TASK=截图` | 在查询权限上，仅允许启动 ID 为 `fixture-b` 的标签，且勾选队列必须恰好是一个名为「截图」的项目任务。包含「仅运行一次」的任务也参与检查。 |

运行权限信任本机当前 Windows 用户和测试副本的项目文件。该用户的其他本机进程也可以访问管道。授权的是现有任务名称，任务内容取自当前项目，尚无逐次确认或游戏资源消耗策略。开发期只在可信、无消耗的测试配置中开启。禁止启用前置程序、预任务或内置特殊任务，禁止由请求传入命令、设备地址、任务参数、资源路径或 Pipeline。只支持有保存地址和设备名的 ADB 或有明确窗口名的 Win32，自动连接时禁止回退到首个设备。

## 调用

使用 [Python 标准库探针](../tests/windows/local_control_probe.py)。先确定同一测试副本的 PID 与绝对路径，探针在写入前会同时验证两者。示例中的 PID、路径及标签 ID 须替换为本次测试值。

```powershell
$probe = @('tests/windows/local_control_probe.py', '--exe', 'F:\MXU-test\control_fixture.exe', '--pid', '1234')
python -B @probe
$start = python -B @probe start --instance-id fixture-b --request-id shot-1 | ConvertFrom-Json
if (-not $start.ok) { throw $start.error.code }
python -B @probe get_run --run-id $start.data.runId
python -B @probe stop --run-id $start.data.runId
```

管道为 `\\.\pipe\mxu-local-control-v1-<PID>`。每个连接一问一答，UTF-8 单行 JSON，以 LF 结束。请求上限 512 KiB，读取、主窗口回执和写入分别限时 5 秒。版本固定为 1，ID 允许英文字母、数字、下划线和短横线，最多 64 个字符。以下为示例。

```json
{"version":1,"requestId":"shot-1","command":"start","instanceId":"fixture-b"}
{"version":1,"requestId":"shot-1","ok":true,"data":{"instanceId":"fixture-b","runId":"cd252363-759e-431c-8088-33fa977b8d5a","status":"starting"}}
```

| 命令 | 附加参数 | 返回 |
| --- | --- | --- |
| `context` | 无 | `project`、`instances`、运行授权会话中最近一次本机请求的 `lastRun` |
| `start` | `instanceId` | 受理后分配 `runId`。同一桌面会话重复提交相同 `requestId` 返回原运行，最多受理 256 个不同的启动请求。 |
| `get_run` | `runId` | 仅查询本次桌面会话受理的运行。提交后与运行历史使用同一 ID。 |
| `stop` | `runId` | 仅针对该运行。终态重复停止只返回结果，不干预其他任务。 |

`starting` 表示连接、资源加载或提交中，`running` 表示已提交，`stopping` 表示停止尚未确认。继续查询到 `succeeded`、`failed` 或 `stopped`。框架完成状态不代表游戏内完成场次。连接阶段失败或取消时可在接口查询结果，未提交的任务可能没有历史记录。客户端重启或主窗口重载会清空本机请求缓存。

错误返回 `ok: false` 和 `error.code`。遇到 `not_ready` 等待客户端加载完成再查。遇到 `busy` 或 `device_busy` 先查看运行状态。遇到 `target_required` 先在标签中选定设备与资源。遇到 `queue_not_allowed` 检查所有勾选项、单次运行和前置程序。遇到 `not_authorized` 核对本进程授权。遇到超时先查询 `context`，仅在同一会话用原请求 ID 复查，禁止换 ID 盲目重发。旧运行查不到时不要以当前标签代替。

## 验证

- `pnpm test` 覆盖目录、任务选项校验、临时队列隔离、消耗提示、同名标签、只读授权、配置变化、确认超时、拒绝和撤销、重复启动、场次进度、旧停止请求、连接中取消、提交期取消和终态。
- 在 MXU 仓库运行 `node --import tsx tests/windows/maafgo_catalog.ts F:\MaaFGO\assets`，将路径替换为 MaaFGO 的资源目录。离线检查各区服的完整任务目录、默认队列，以及代打后截图与手动设置生成的参数。无需连接设备。
- `python -B tests/windows/test_local_control_probe.py -v` 使用独立命名管道测试探针。Rust 的 `local_control` 和 `commands::types` 测试覆盖传输限制、访问范围与任务身份。
- [隔离测试](../tests/windows/local_control_smoke.py)在测试宿主旁新建目录，复制运行库并创建独立配置。须使用完整版 Python 3.12（含 Tk）、嵌有前端且不自行提权的测试宿主、配套 MaaFramework 运行库目录和 MaaFGO 的截图节点。宿主可在构建副本的 `src-tauri/src/bin/control_fixture.rs` 中调用 `fn main() { mxu_lib::commands::system::init_cli(); mxu_lib::run(); }`，前端构建后使用 `cargo build --release --features tauri/custom-protocol --bin control_fixture --locked`。测试只连接脚本创建的独立窗口，保留输出目录便于复核。

```powershell
$smoke = @('tests/windows/local_control_smoke.py', '--exe', 'F:\MXU-test\control_fixture.exe', '--maafw', 'F:\MXU-test\maafw', '--screenshot', 'F:\MaaFGO\assets\resource\base\pipeline\截图.json')
python -B @smoke
python -B @smoke --stop
```
