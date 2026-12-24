# 外部插件接口 v1

## 文件与清单

.amoplugin 是 UTF-8 JSON 文本，结构为 `{ "manifest": <清单对象>, "files": { "main.js": <源码字符串> } }`。总计最多 512 KiB（按序列化后字节计），main.js 最多 384 KiB。清单源文件最多 512 KiB。所有对象严格校验，禁止额外字段、重复键和危险键 __proto__、constructor、prototype。文本避免控制字符、不可见方向控制符及无效代理项。字符长度按 JavaScript 字符串 length 计。

完整清单可参考 [随手本](examples/notebook/manifest.json) 和 [任务助手](examples/tasks/manifest.json)。以下字段除 sidebar 外均必填。

| 字段 | 规则 |
| --- | --- |
| id | 最多 36 字符，`^[a-z][a-z0-9]{1,15}(\.[a-z][a-z0-9]{0,15}){1,3}$`。禁止 amo、studio、internal 首段及 com.amo 命名空间，任一段不得用危险键名 |
| name、description | 名称 1–48，描述 1–180，可多行描述 |
| version | 三段点分十进制整数，分别 0–9999，无多余前导零 |
| apiVersion、entry | 数字 1 和字符串 main.js |
| permissions | 权限字符串数组，不能重复；下表列出可选项 |
| contributes.commands、contributes.tools | 各最多 8 个 { id, label, description } |
| contributes.settings | 最多 8 个 { id, label, default }，default 为 0–512 字符字符串 |
| contributes.events | [] 或 ["tasks.changed"] |
| contributes.sidebar | 可选 { label } |

各数组即使为空也要提供。命令、工具、事件、侧栏至少有一种。局部 id 符合 `^[a-z][a-z0-9]{0,15}$`，组内唯一且不能使用危险键名。label 为 1–48 字符单行文本。所有 description 遵循相同限制。

| 权限 | 用途 |
| --- | --- |
| storage | 读取本插件 data，通过命令或事件整体替换 |
| tasks.read | 读取所选本机工作区的任务摘要 |
| tasks.create | 通过命令向用户提议创建任务 |
| notifications.send | 通过命令或事件发送通知 |
| tools | 提供工具，当且仅当工具数组非空时声明 |
| events | 订阅事件，当且仅当事件数组非空时声明 |

## 同步入口

main.js 顶层定义函数，无 import、export、require、Node 或网络访问。每次调用只依赖请求中的数据。不要用全局变量保存状态。编辑器使用的请求、响应和函数类型见 [index.d.ts](index.d.ts)。

```js
function activate(request) {
  if (request.kind === "event") return {};
  return { text: "收到 " + request.id };
}
```

request 包含 kind、id、input、settings（设置 id 到字符串的映射）、grants（实际授权子集）。按 grants 判断能力，处理缺省的 tasks（{ title, column } 数组）和 data（上次保存的 JSON）。命令与工具的 input 最多 2048 字符。

| kind | id | 允许的返回字段 |
| --- | --- | --- |
| command | 命令局部 id | text、view、data、notification、task |
| panel | sidebar | text、view |
| tool | 工具局部 id | text、view |
| event | tasks.changed | data、notification |

工具对外名称为 ext_ 加插件 id（点换成下划线）、下划线和工具局部 id。工具仅向权限范围内的普通本机会话提供。会话可能缓存清单，启用后可能需要重新连接工具或新开会话。停用、升级或修改设置会令旧工具失效。模型能读取插件通过工具返回的内容，工具说明和结果均应视为外部数据。

任务权限绑定一个本机项目。tasks 最多包含 100 条未归档本地任务，排除远程副本和机器人会话卡，标题上限 512 个字符。column 为 todo、doing、review、done。tasks.changed 是合并后的本地任务更新信号，没有任务正文。绑定项目后只接收该项目的信号。单独授予事件权限只告知本机发生变化。宿主可在更新后重新请求只读面板。

存储按插件及授权项目分开。没有绑定项目时使用独立的本机数据区。切换项目后不会自动迁移数据，切回原项目再授予存储权限可读回。一个插件最多 16 个数据区。设置在该插件所有授权范围中共享，请勿在设置中填写令牌、密钥等秘密。

返回同步纯 JSON 对象，总计最多 64 KiB。各字段可省略。不要返回 Promise、函数、循环引用或 HTML 界面。所有展示内容均按纯文本处理。

- text 最多 8192 字符。
- view 为 { title, rows }，标题 1–100 字符，rows 最多 32 个 { label, value }，标签 1–64，值 0–1024。由宿主负责渲染。
- data 最多 32 KiB，写入会整体替换已有值。省略表示保留。
- notification 为 1–240 字符单行通知。
- task 为 { title }，标题为 1–160 字符单行文本。返回后由宿主管理提案及二次确认，插件无法自行确认，也不能据此声称已创建任务。
