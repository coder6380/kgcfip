# 私人优选IP管理

## 更新日志 (2026-08-30)

-   **增加本地测速兜底**: 纯网页测速受浏览器机制限制（DNS解析问题）影响，时不时无法使用。为此新增本地测速程序，在网页测速不可用时自动兜底，保证能够继续使用。

## 简介 (Introduction)
一个帮你自建 Cloudflare 优选 IP/域名 库的小工具，

-   **网页+本地**: 不用下载和安装任何客户端软件。只要有浏览器就能测出优选IP。（鉴于网页测速不稳定，加入本地程序兜底）。
-   **私人IP库**: 用这个工具，测出来的都是你自己的，干净、高速，不怕 IP 被滥用导致连不上或被封。
-   **多场景管理**: 家里、公司、手机流量，网络环境不一样，好用的 IP 也不一样。你可以给不同场景建个分组，比如“公司摸鱼专用”、“回家看片专用”。
-   **订阅API**: 生成一个订阅链接。带参数筛选，配合其他工具使用，以后就不用手动换 IP 了。这边测速更新了，那边自动就用上最新。

## Agent 测速

在测速页面选择“Agent 测速”，填写完整的服务地址并点击“检测服务”。本机默认地址为 `http://127.0.0.1:23456`；远程服务可填写例如 `https://agent.example.com:8443` 的地址。旧的本机端口设置会自动带入。

Go Agent 默认仅监听本机；远程使用时可用 `--listen-host` 和 `--listen-port` 指定可访问的监听地址和端口，并确保网页所在设备能访问该服务。HTTPS 网页连接远程 Agent 时需要 HTTPS 服务（例如 HTTPS 反向代理），代理需要保留 Agent 的接口路径并允许网页跨域访问。Agent 没有身份验证，远程部署应通过受保护的代理或私有网络限制访问。

Agent 显示和筛选的延迟是三次 TCP 连接耗时的中位数；扫描和复测使用相同口径。开启代理池时，延迟包含代理连接耗时。Agent 检查 HTTPS trace 获取机房信息，并通过固定的 WebSocket 测试服务验证握手；该服务异常可能导致检查失败，WebSocket 通过也不能保证代理一定可用。

Agent 可选代理池：启动时通过 `--proxy` 提供代理地址（多个地址用逗号分隔），或通过 `--proxy-api` 提供代理池 API；两个参数可同时使用。地址支持 `http://用户名:密码@127.0.0.1:8080`、`socks5://127.0.0.1:1080` 等格式，不带协议时按 HTTP 代理处理。API 支持每行一个地址、字符串数组，或 `data`、`proxies` 字段为字符串数组的 JSON。HTTP/HTTPS 代理需支持 CONNECT。Agent 启动时获取代理，不定时刷新。代理连接、转发或测速出错时，Agent 会通过该代理复查 Cloudflare trace；连续两次返回 HTTP 407、服务商认证错误 435、436 或连接被拒绝时，先换用已有代理，没有剩余代理时才请求 API，并重试一次。超时或其他无法确认原因的错误不会触发提取。异常时两次补充获取至少间隔 30 秒；新提取的代理在成功验证前如果也失败，将暂停继续提取并保留该代理进行后续检查。代理复查成功时不会因单个目标失败而更换代理。启用后扫描、延迟和下载测速均走代理；代理不可用时不会回退直连。延迟和速度反映的是代理出口到目标的整条链路，不能代表本机直连效果。代理池 API 获取请求、代理服务器连接和网页的域名解析仍由本机网络发起。

例如 Windows 下运行 `kgcfip-agent.exe --proxy "http://127.0.0.1:8080"`，或运行 `kgcfip-agent.exe --proxy-api "https://example.com/proxies"`。代理池由 Agent 启动参数配置；浏览器测速不使用 Agent 代理池。

## 部署教程 (Deployment Guide)
可以克隆到本地后安装相关依赖，本地启动服务测试正常后，执行deploy命名部署。
推荐使用 GitHub + Cloudflare Pages 的方式进行全自动部署。


### 步骤 1: Fork 本项目到你的 GitHub

### 步骤 2: 在 Cloudflare 创建所需服务

在部署之前，我们需要在 Cloudflare 上创建一个用于存储数据的 KV 存储空间。 

-   登录 Cloudflare Dashboard。
-   在右侧菜单中选择 `Workers & Pages` -> `KV`。
-   点击 `Create a namespace`，输入一个名称（例如 `IP_KV`），然后创建。
### 步骤 3: 连接 GitHub 并部署
-   在 Cloudflare Dashboard，进入 `Workers & Pages`。
    -   点击 `Create application(创建应用程序)`  -> `想要部署 Pages？开始使用` -> `Connect to Git(导入现有 Git 存储库)` 。
-   选择你刚刚 Fork 的仓库，点击 `Begin setup`（开始设置）。
-   **配置构建设置 (非常重要):**
    -   **Project name (项目名称)**: 随便起个你喜欢的名字。
    -   **Production branch (生产分支)**: 保持 `main` 或 `master` 不变。 
    -   **Framework preset(框架预设)**: 选择 `无`。
    -   **Build command(构建命令)**: 确保这里是 `npm run build`。 
    -   **Build output directory(构建输出目录)** : 确保是 `dist`。 
-   点击 `Save and Deploy（保存并部署）`。Cloudflare 会开始第一次构建，这次构建**可能会失败或者不完整**，因为我们还没配置环境变量和 KV，别急，继续下一步。

### 步骤 4: 配置项目

等待第一次部署结束后（无论成功失败），进入你新创建的 Pages 项目，点击 `Settings（设置）`。 

#### a. 添加环境变量
-   进入 `Settings（设置）` -> `Environment variables（变量和机密）`。
    -   点击 `Add (添加)`，添加以下三个 **Production** (生产环境) 环境变量，值要换成你自己的，越复杂越好：
    -   `LOGINPW`: 你的后台登录密码。
    -   `JWT_SECRET`: 随便一长串随机字符，用于会话安全。
    -   `APITOKEN`: 订阅链接用的，也随便一长串。

#### b. 绑定 KV 存储 
-   进入 `Settings` -> `Functions`。
-   向下滚动到 `KV Namespace Bindings`，点击 `Add binding`。
    -   **Variable name** (变量名): **必须**填写 `IP_KV`。
    -   **KV namespace** (KV 命名空间): 选择你在 **步骤 2** 创建的那个 KV 命名空间。
-   点击 `Save`。

### 步骤 5: 重新部署，大功告成！

所有配置都完成后，我们需要让配置生效。 ✅

-   回到项目的 `Deployments` 标签页。
    -   找到最新的那条部署记录，点击右边的 `查看详细信息`，选择管理部署-> `Retry deployment` (重试部署)。
-   等待部署流程走完，你的私人优选 IP 管理系统就上线了！

---
# 私人优选IP管理展示
<img width="1807" height="5115" alt="PixPin_2026-08-30_19-36-10" src="https://github.com/user-attachments/assets/46f71523-703e-41e1-b446-734c52d9bf7b" />


&copy; 本系统仅用于个人学习和研究目的，禁止用于任何商业用途。请勿将优选IP用于任何违反Cloudflare服务条款和违反法律法规的活动。 ⚖️
