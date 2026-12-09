# Rust 搜索证据选择实验

## 范围

这是 `selectEvidence` 的 Rust 子进程实验，不是完整 Rust `web_search`：联网、HTML 解析、排序融合、缓存、引用及权限仍由现有 TypeScript 实现负责。没有注册到生产工具，也没有改变桌面版。

实验目录保留源码、Cargo 锁文件与可重跑基准；`target` 构建产物和每次生成的 `results.json` 不纳入版本管理。协议为顺序 JSON Lines，返回 UTF-16 单元数组，避免片段切割时损失 JavaScript 的孤立代理单元。此协议不是公开工具接口；尚未覆盖所有 Unicode 大小写、空白或异常输入边界，不能视为生产兼容实现。

依赖来自 crates.io registry：regex 1.13.2、serde 1.0.229、serde_json 1.0.157；精确传递依赖与 registry checksum 见 Cargo.lock，由 Cargo 下载校验。没有复制第三方实现源码，没有加入运行时搜索 API Key。

## 重跑

在仓库根目录，确保 Cargo 可用且已安装 MSVC C++ / Windows SDK：

```powershell
npm run build
cargo test --locked --manifest-path experiments\rust-web-search\Cargo.toml
cargo build --release --locked --manifest-path experiments\rust-web-search\Cargo.toml
node experiments\rust-web-search\benchmark.mjs --network
```

不带 `--network` 只测本地 CPU 与通信。基准通过 stdin/stdout 调用一个常驻 Rust 进程，结束时关闭；没有额外常驻服务。网络模式仅向搜索引擎发送三个固定公开查询并访问其结果，不发送项目代码。

## 已确认结果（2026-12-07，本机单次实验）

Rust 1.100.1 release，Node v26.12.0；109 个固定/生成输入逐项输出比较通过（`assert.deepEqual` 全等）。Rust 单元测试 6 通过，1 个 `#[ignore]` 性能分层测试不计入常规测试。

每组输入 20000 UTF-16 字符；先预热，7 轮、每轮 CPU 1000 次；通信耗时每轮顺序调用 30 次。下表为每次调用中位数，单位 ms，同一轮运行内对比：

| 输入 | TS 内部 | Rust 内部 | Rust 含 JSON/管道/解码 | Rust 内部相对 TS | 含通信相对 TS |
| --- | ---: | ---: | ---: | ---: | ---: |
| 英文段落 | 0.3033 | 0.2350 | 0.6359 | 1.29× | 0.48× |
| 中文段落 | 0.6117 | 0.5632 | 1.1953 | 1.09× | 0.51× |
| 长段落 | 0.0699 | 0.1260 | 0.3388 | 0.55× | 0.21× |

改写前同一基准的 Rust 内部为 0.5440 / 1.4359 / 0.2284 ms，改写后为 2.31× / 2.55× / 1.81× 提速（各约 2 倍）。改写手段：用指向输入缓冲的 UTF-16 `[offset, len]` 区间代替自持字符串，查询词打包进单个 `Vec<u16>` 并按首单元排序分桶，候选计分改为一次遍历，协议改为返回区间而非片段拷贝。

结论：**纯计算层已与 TS 持平或略快（英文 1.29×、中文 1.09×），但长段落仍慢 1.8 倍，且子进程 + JSON 通信后全面变慢（0.21–0.51×）。** 通信开销（约 0.30–0.73 ms）显著大于计算本身，因此继续优化算法无法让当前子进程方案整体超过 TS；要真正提速必须改为同进程集成（N-API / wasm）。启动到首次空请求回复约 171ms，仅单次观测，不是启动分布。TS 各轮中位数在两次运行间有约 ±25% 漂移，只有同一次运行的比值可信。

现有完整 TS 工具联网单次冷/热缓存观测（改写前采样，未重跑）：Node.js 查询 2098.7/1.7ms，Rust 查询 1519.4/153.2ms，TypeScript 查询 2696.8/1.7ms。三题均为 partial；失败页面不缓存，因此热查询仍可能联网。这里没有完整 Rust 搜索耗时，不得由这些数字计算完整搜索语言提速。

更重要的质量问题：Node.js 结果未直接命中 release schedule；其余查询出现明显无关站点，TypeScript 查询甚至返回无关成人站点。已停止继续联网采样。仅确认返回结果异常，原因尚未定位，不能断言来自引擎、代理或解析层；这些延迟不能当成有效答案的性能成绩。下一步应先核验查询与上游响应、拒绝明显不相关候选，再考虑全量 Rust 移植。

原始明细在本地生成的 results.json；上述记录来自最终运行输出。共享宿主环境可能影响时序，无硬件隔离或统计显著性承诺。未验证真实模型回答、质量评分或 token 降幅。

可选 `cargo fmt` 曾退出码 1：minimal 工具链未安装 `cargo-fmt.exe`。未为格式化额外安装组件；移除该可选步骤后测试、release 构建与基准均退出码 0。
