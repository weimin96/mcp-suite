# T-21 Modra WASM 与大场景评估

## 原生 release 基准

从仓库根目录执行，使用已安装的 npm workspace 依赖和本机 Cargo 缓存。

```sh
manifest=products/modra/crates/modra-kernel/Cargo.toml
cargo build --offline --locked --release --manifest-path "$manifest"
export MODRA_KERNEL_BIN="$PWD/products/modra/crates/modra-kernel/target/release/modra-kernel"
node --import tsx products/modra/scripts/benchmark-native-templates.mts
node --import tsx products/modra/scripts/benchmark-native-templates.mts --count 300
```

每组在独立 Node 进程中运行。默认 60 个球体，使用 32 segments 和一个共享模板，实例仅平移。旧完整网格、紧凑计划和原生展开网格各用独立缓存。冷、热和移动首个实例三种状态均校验实例 ID、模板引用、三角形计数、场景 AABB、逐实例顶点和完整索引顺序。紧凑计划按平移和 f32 量化展开坐标，与原生展开逐值相等，与旧内核逐坐标误差不超过 0.001 模型单位。AABB 同样使用 0.001 容差。断言失败时退出非零，几何校验和 JSON 序列化均在计时之外。

aarch64 macOS、Node 24.19.0、原生 release 内核的单次测量。两组均只构建一个紧凑模板，原生展开在移动阶段只重新变换一个实例。

| 实例 / 三角形 | 路径 | 冷 / 热 / 移动一项（ms） | JSON（字节） |
| --- | --- | ---: | ---: |
| 60 / 57,600 | 旧完整网格 | 377.47 / 1.74 / 8.98 | 11,330,134 |
| 60 / 57,600 | 紧凑计划 | 3.99 / 0.70 / 0.97 | 212,728 |
| 60 / 57,600 | 原生展开网格 | 305.53 / 0.91 / 5.98 | 未单独测量 |
| 300 / 288,000 | 旧完整网格 | 1,626.89 / 247.80 / 243.06 | 56,655,587 |
| 300 / 288,000 | 紧凑计划 | 6.65 / 2.53 / 2.55 | 266,362 |
| 300 / 288,000 | 原生展开网格 | 1,456.52 / 4.17 / 8.39 | 未单独测量 |

耗时包括各路径在 Node 中实际执行的缓存查找和数据处理。旧网格缓存最多 256 项，300 实例时热路径仍会重建部分网格。两条完整网格路径都产生 CPU 世界坐标网格，紧凑计划产生模板和实例变换。JSON 字节数按未压缩序列化计，未测量二进制网格、HTTP 传输、峰值内存、浏览器帧率或 GPU 显存。球体平移结果不覆盖旋转、缩放、混合模板、建筑构件或含布尔和来源依赖的场景。

## WASM 构建与宿主边界

```sh
CARGO_TARGET_DIR="$(mktemp -d)" cargo build --offline --locked --release \
  --target wasm32-unknown-unknown \
  --manifest-path products/modra/crates/modra-kernel/Cargo.toml
```

在 aarch64 macOS 的 Homebrew Rust 1.98.0 上实际执行，退出码为 101，`itoa` 和 `either` 编译报 `E0463: can't find crate for core`。`rustc --print target-libdir --target wasm32-unknown-unknown` 所指目录不存在。构建使用本地缓存，未安装目标或访问网络，未得到 WASM 产物，目标兼容性及浏览器运行待验证。

当前 `modra-kernel` 是 Rust CLI。Node 服务通过 `spawnSync` 传入命令参数和 JSON stdin，从 stdout 读取网格、查询响应或导出字节，并处理超时和失败。浏览器无法直接沿用这套进程与标准流协议。浏览器当前按服务端版本获取渲染计划并实例化显示。未来 WASM 可在 Web Worker 中计算预览，服务端仍负责访问授权、版本冲突检查、写入、持久化与正式导出。预览结果不能作为写入提交或导出完成依据。

建议把与宿主无关的几何求值拆成 Rust 库入口，接收版本化的已求值几何输入，返回有界的顶点、法线、索引、边界和结构化错误。CLI 保留现有 I/O 适配，WASM 适配层通过 Worker 传递 typed arrays。用同一份固定输入比较原生与 WASM，包括 60/300 实例和平移、支持变换的非对称基本体、无效引用和非法参数。对稳定拓扑精确比较索引与三角数，对坐标、法线和边界使用约定容差，并比较错误语义。布尔、NURBS 和 B-rep 应按各自对照样本独立验收。当前评估未实现该 API 或运行跨宿主对照，独立 OCCT CAD 内核也未纳入本次 WASM 构建。

## BIM 与 IFC

共享几何模板与场景实例表达几何复用、位置和显示属性。楼板、塔身、幕墙等参数化或可视化构件可用于概念建模。BIM 与 IFC 交换还需要语义实体和稳定标识、空间层级与构件归属、类型和属性集、单位与坐标约定，以及开洞、连接等关系。三角网格、GLB 和独立 CAD 内核的 STEP 几何交换无法提供这些 IFC 语义合同。本次不支持 IFC 导入、导出或保真往返，也不验证工程 BIM、算量、规范审查或结构验算。
