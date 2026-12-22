# 身体电量算法调研：开源实现、论文/白皮书/专利支撑

调研日期：2026-10-14。调研对象：health-mcp 的 body battery 模型（`body-battery.json` + `walkBodyBattery`，仿 Garmin Body Battery：分钟级积分 5–100 储能；睡眠中充电 = `sleep_charge_per_stress_point(0.035) × max(0, 30 − 压力分)` 每分钟；心率储备超 0.3 线性耗电；充电不含睡眠时长/阶段项）。

## 结论摘要

1. **开源**：没有找到 Garmin Body Battery 的开源复刻。Garmin/Firstbeat 从未公开该公式；GitHub 上相关项目全部是数据下载、展示或消费 Garmin 已算好的值。可复用的开源积木是 HRV 工具箱（pyHRV / RHRV / PhysioNet）和 Baevsky 应激指数公式。
2. **论文**：概念层面有清晰传承——Firstbeat 2014 白皮书的「body resources 在恢复期累积、压力期消耗」就是 Body Battery 的原型；BFI 专利（US7192401B2）给出了递归疲劳 + 指数恢复的公开公式；Karvonen 心率储备和 Banister fitness-fatigue 是标准模型。但 **Garmin Body Battery 这个复合分本身没有经过同行评审的独立效度验证**，公式不公开。
3. **对我们模型**：压力阈值线性充电（间接支撑）、心率储备耗电（间接支撑）都能在文献里找到方法论来源；**充电不含睡眠时长/质量项查无依据，且与 Garmin 官方描述相悖**（官方说夜间充电由 HRV + 睡眠质量 + 睡眠阶段共同决定）。这正是用户报告「睡 4 小时也充到 91」问题的文献学证据。
4. **参数标定**：没有任何公开的真实充电速率可抄。社区经验值（低压力下约 7 小时充满，约合 7–10 分/小时）暗示我们 0.035 的系数偏大数倍，与主对话中调参模拟的结论一致。

---

## 1. 开源实现

### 1.1 直接复刻：没有找到

- GitHub topic `bodybattery` 仅 2 个仓库，都是数据下载器：https://github.com/topics/bodybattery
- 多轮检索（GitHub 域内、reverse engineering、reimplementation 关键词）找到的项目全部属于三类，均**不重算** Body Battery：
  - **数据管道**（下载 Garmin Connect 数据到本地）：GarminDB (tcgoetz)、dominikrappaport/garmindownloader、diegoscarabelli/garmin-health-data、cyberjunky/ha-garmin、cyberjunky/home-assistant-garmin_connect。
  - **展示层**（读取设备上报值）：Gadgetbridge 显示 Garmin 设备上报的 stress / body energy，不本地计算（issue #4020 只求加 goals）：https://codeberg.org/Freeyourgadget/Gadgetbridge/issues/4020
  - **消费层**（把 Body Battery 当输入做 readiness 评分）：BorisBW/claude-fitness-cn、thejens/garmin-claude、unboagable/garmin-analysis、chenhunghan/garmin-mcp-app。
- 侧面证据：Doherty 2025 综述指出 14 个厂商复合分没有一家公开确切公式（见 2.3）。
- 结论：**想找一份可对照的参考实现，没找到；这部分只能自己写。**

### 1.2 可复用的开源积木

- **pyHRV**（Python HRV 工具箱，含 Baevsky 应激指数等 78 个参数）：https://github.com/PGomes92/pyhrv
- **RHRV / PhysioNet HRV Toolkit**（R / C，经同行评审的经典实现）：https://archive.physionet.org/tutorials/hrv-toolkit
- **Baevsky 应激指数**（公开公式，源自苏联航天医学）：`SI = (AMo × 100) / (2 × Mo × MxDMn)`，Kubios 文档有公式定义：https://www.kubios.com/blog/hrv-analysis-methods
- **Banister 脉冲响应模型**（fitness-fatigue 双指数，公开公式，有多种开源实现）：综述 https://pmc.ncbi.nlm.nih.gov/articles/PMC12880663 ；经典解释 https://www.trainingpeaks.com/learn/articles/the-science-of-the-performance-manager
- 本项目的训练负荷部分（TRIMP/CTL/ATL）与 Banister 家族同源。

## 2. 论文、白皮书、专利

### 2.1 Firstbeat（Garmin 2020 年收购，Body Battery 的底层技术）

- **Stress and Recovery Analysis Method Based on 24-hour Heart Rate Variability（2014）**——核心文档：
  - 「Body resources = Ability to cope with demands put upon individual. The balance between stress and recovery reactions is used for estimating whether the body resources have been accumulated or consumed during the measured period. Stress reactions can therefore be compensated with good recovery.」
  - 其 Figure 7 直接画「身体资源」在恢复期上升、压力期下降，灰色睡眠段充电——这就是 Body Battery 的概念原型。
  - 状态识别：物理活动（VO2 > 30% VO2max）、活动后恢复（EPOC 超阈值后下降）、恢复（副交感主导，低 HR、高 HRV）、压力（交感主导，HR 升高、HRV 降低）、未识别（>75% 伪迹）。
  - 平衡的算法口径：「strength of the reactions and duration of the states」——强度 × 时长。
  - PDF：https://www.firstbeat.com/wp-content/uploads/2015/10/Stress-and-recovery_white-paper_20145.pdf
- **Heart Beat Based Recovery Analysis for Athletic Training（2012）**：recovery index、Quick Recovery Test，用恢复期 HRV 监测恢复状态。PDF：https://www.firstbeat.com/wp-content/uploads/2015/10/white_paper_recovery.pdf
- **A Sleep Analysis Method Based on Heart Rate Variability（2019）**：HRV + 加速度做睡眠分期。PDF：https://assets.firstbeat.com/firstbeat/uploads/2019/11/A-Sleep-Analysis-Method-Based-on-Heart-Rate-Variability-071119.pdf
  - 该睡眠分期方法有同行评审验证（JMIR mHealth uHealth 2021，40 个夜晚对 PSG）：wake 准确率 0.93、慢波睡眠 0.87、REM 0.84：https://www.sciencedirect.com/org/science/article/pii/S2291522221000929
- **EPOC 白皮书**（运动负荷/恢复需求的生理建模）：https://www.firstbeat.com/en/download-epoc-excess-post-exercise-oxygen-consumption
- 白皮书总目录：https://www.firstbeat.com/en/science-and-physiology/white-papers-and-publications

### 2.2 专利

- **US7192401B2**（Firstbeat 2002 申请，现属 Garmin Jyväskylä Oy，已过期）「Method for monitoring accumulated body fatigue for determining recovery during exercise or activity」——最接近「能量储备」的公开公式：
  - 累积：`BFI(t+1) = BFI(t) + f(BFI(t), exercise_intensity(t), Δt)`（BFI = Body Fatigue Index，分段线性上升）。
  - 恢复：比例/指数衰减——「The recovery is exponentially inversely proportional to time, i.e., at the beginning the progress of the recovery is the fastest」，基于 EPOC 建模，恢复曲线形状与已累积疲劳量无关。
  - https://patents.google.com/patent/US7192401B2/en
- **US7330752B2**（Firstbeat）「Procedure for detection of stress by segmentation and analyzing a heart beat signal」：https://patents.google.com/patent/US7330752B2/en
- **US9750415B2**（WHOOP，非 Garmin）「Heart rate variability with sleep detection」：恢复分 = HRV、静息心率、睡眠质量（sleep score）、近期负荷的加权组合。说明行业里「恢复分含睡眠项」是常规做法：https://patents.google.com/patent/US9750415B2/en

### 2.3 效度验证（针对 Garmin Body Battery 本身）

- **Doherty et al. 2025**, "Readiness, recovery, and strain: an evaluation of composite health scores in consumer wearables", Translational Exercise Biomedicine, DOI 10.1515/teb-2025-0001：评估 10 家厂商 14 个复合分，**没有一个公开确切算法公式，也很少有针对临床相关性的同行评审效度验证**。https://www.degruyterbrill.com/document/doi/10.1515/teb-2025-0001/html
- **伞形综述（Keeping Pace with Wearables, 2024, PMC11560992）**：stress / training readiness / body battery 这类「bespoke biometrics」**都没有经过正式效度验证**；全部潜在验证研究只做了 3.5%（54/1550）。https://pmc.ncbi.nlm.nih.gov/articles/PMC11560992
- **Dial et al. 2025**（输入层验证，Physiological Reports 13(16):e70527, DOI 10.14814/phy2.70527）：夜间 HRV 对 ECG 的吻合度——Oura Gen4 CCC=0.99、WHOOP=0.94、**Garmin Fenix 6 = 0.87（论文归为 poor agreement）**、Polar=0.82；536 个夜晚、13 人。https://pmc.ncbi.nlm.nih.gov/articles/PMC12367097
- **Garmin 压力分效度（2025）**：Garmin stress score 与 HR、RMSSD、SD2/SD1 显著相关（独立评估）。https://www.researchgate.net/publication/387887464
- **没有找到**任何直接验证 Garmin Body Battery 分数本身（对照生理金标准或主观疲劳量表）的同行评审研究。
- 专家反方观点：HRV4Training 创始人 Marco Altini 称 recovery/sleep 这类复合分「没有科学或生理学基础」（针对 WHOOP 语境，但同类适用）：https://medium.com/@altini_marco/using-the-whoop-band-for-on-demand-heart-rate-variability-hrv-analysis-78eabd265189

### 2.4 Garmin 官方对 Body Battery 的公开描述

- 支持 FAQ：使用 HRV、stress、sleep、activity 四类输入；「Even if you sleep through the night, elevated stress levels during sleep can reduce how much your Body Battery recharges」；新设备有 5–7 天学习期。https://support.garmin.com/en-IN?faq=VOFJAsiXut9K19k1qEn5W5
- Index Sleep Monitor 手册（2025-09）：**「analyzes your heart rate variability, sleep quality, and sleep stages to determine your overnight Body Battery™ change」**——官方明确夜间充电取决于睡眠质量与睡眠阶段。https://www8.garmin.com/manuals/webhelp/GUID-4462687B-8DF5-4719-872E-E16754F9D4B0/EN-US/GUID-44A1F82A-2091-49A2-8187-2E81D8DEAA1F.html
- Garmin 博客：「A good night's sleep is your best opportunity to recharge your Body Battery to near max capacity. There is a huge difference between 90 or 60 in the morning.」https://www.garmin.com/en-US/blog/fitness/5-reasons-your-body-battery-running-low
- 社区经验（非官方，仅供标定参考）：整夜压力约 10（<25 的蓝色区）时约需 **7 小时**充到 100；压力 >25 充电很慢或不充。https://forums.garmin.com/apps-software/mobile-apps-web/f/garmin-connect-mobile-andriod/312624/any-ways-to-improve-body-battery-and-stress-readings

### 2.5 支撑「睡眠时长/质量应影响恢复」的睡眠科学

- **Van Dongen et al. 2003**, SLEEP 26(2):117-126, DOI 10.1093/sleep/26.2.117：4h / 6h / 8h 睡眠剂量的剂量反应研究，慢性睡眠限制产生逐日累积的神经行为赤字（4h 组最重）。https://pubmed.ncbi.nlm.nih.gov/12683469
- **Karvonen 心率储备（1957）**：`(HRmax − HRrest) × %intensity + HRrest`，ACSM 推荐的标准强度模型。https://bcmj.org/articles/science-exercise-prescription-martti-karvonen-and-his-contributions
- **Banister 脉冲响应模型（1975）**：performance = fitness − fatigue，两个指数衰减项；疲劳衰减时间常数是公开的模型族。https://pmc.ncbi.nlm.nih.gov/articles/PMC12880663

## 3. 对我们模型的意义（逐条判定）

| 建模选择 | 判定 | 依据 |
| --- | --- | --- |
| 压力阈值线性充电 `k × max(0, T − stress)` | **间接支撑** | Firstbeat 2014 白皮书直接描述「恢复期资源累积、压力期消耗、强度×时长」；线性形式、阈值 30、系数 0.035 无公开出处。注意 Garmin 自己的 rest 边界约在 25（低于我们的 30） |
| 心率储备线性耗电 `1.2 × (reserve − 0.3)` | **间接支撑** | HRR 是标准强度量纲（Karvonen/ACSM）；Firstbeat 用 VO2/EPOC 建模活动负荷。0.3 阈值与 1.2 系数无公开出处 |
| 充电不含睡眠时长/质量/阶段项 | **查无依据，且与官方描述相悖** | Garmin 官方：夜间变化由 HRV + 睡眠质量 + 睡眠阶段决定；好睡眠才接近充满；睡眠中压力高会减少充电。睡眠科学：时长剂量反应（Van Dongen）。BFI 专利的恢复是 EPOC 驱动的指数衰减，也不是「低于阈值匀速充」 |
| 参数标定（充电速率量级） | **无权威数值** | 唯一公开锚点是社区经验：低压力 ~7h 充满 ≈ 7–10 分/小时，压力 >25 极慢。我们当前在压力 25 时 10.5 分/小时、压力 10 时 42 分/小时，量级明显偏大；BFI 专利暗示指数（先快后慢）恢复动力学可作未来模型形状参考 |

### 对「睡 4 小时也充到 91」的直接回答

- 模型行为（充电只由压力×时间决定、约 4 小时充满）在公开文献里**找不到任何支持**；Garmin 官方描述和睡眠剂量反应研究都指向「短睡应显著减少充电」。
- 有依据的修法方向（按文献支持度排序）：
  1. 降低 `sleep_charge_per_stress_point`（最小改动，参数层可做；社区锚点暗示 0.015–0.02 量级）；
  2. 让充电依赖睡眠时长/阶段（Garmin 官方口径；需要睡眠阶段数据，我们已有 deep/light/REM/awake 分钟数）；
  3. 把充电形状从线性改为指数趋近（BFI 专利的恢复动力学；改动最大）。

## 4. 调研局限

- Garmin/Firstbeat 从未公开 Body Battery 的实际公式，所有「支撑」只能到概念与方法层，无法逐项对照系数。
- 社区经验值（论坛）是 anecdotal，只作量级参考。
- 「没有找到开源实现 / 没有找到直接效度验证」是检索结论，不排除存在未检索到的小众项目或非英文资料。

---

## 附注（2026-10-14）：参数已按本文建议调整

`sleep_charge_per_stress_point` 从 0.035 调到 **0.025**（典型夜间压力下约 7.5 分/小时，落在本文社区锚点 7–10 分/小时区间），线上（/opt/health-mcp）与仓库同步。用真实历史实测三档：醒来峰值 8 小时那晚 100 → 94，4 小时那晚 91 → 74；0.02 更激进（70/44）但把全历史量程压到 71 以下，0.03 区分度不足（100/85），故取 0.025。
## 附注（2026-10-15）：加入剩余容量阻尼，`charge_saturation_target = 90`

本文指出的「充电只由压力×时间决定」在参数层改不干净（0.02 把量程压到 71 以下已实测），所以给充电项加了
剩余容量阻尼。第一版把倍率写成「下限处 1、`max_level` 处 floor」的直线，实测发现线性阻尼的收敛点恒在
天花板上，而 Charging 的均衡位对充电速率高度敏感，任何有意义的阻尼都会把整条曲线压低——「夜里能到 90」
和「四小时别充满」在这套模型里是同一个现象，不可能只要一半。

所以收敛点改由目标钉住：倍率为

    charge_saturation_floor + (1 − charge_saturation_floor) × max(0, (target − 电量) / (target − min_level))

下限处倍率 1，`target` 处降到 `charge_saturation_floor`（默认 0），目标之上充电项为零、只剩耗电。
`Math.max(0, …)` 是这条公式的定义域截断，与 reserve、`hrRatio` 的截断同一种写法。`floor` 保留的意义是
它同时是关掉阻尼的开关（取 1 则倍率恒为 1，数值与引入阻尼前逐位一致）以及把收敛点抬到目标之上的旋钮。
`level` 取区间起点的值，所以积分是线性递推，`sleep_charge_per_stress_point` 只决定逼近目标的快慢。

真实历史（仓库 data/ 5 天，全历史连续积分）二维扫描，各日峰值、末值与合成夜：

| target | k | 各日峰值 | 各日最低 | 末值 | 触顶 | 触底 | 4h@压力15 | 8h@压力15 | 4h@压力25 | 8h@压力25 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| （未阻尼） | 0.025 | 65/93/87/86/87 | 25/34/50/57/54 | 76.0 | 否 | 否 | 100 | 100 | — | — |
| 90 | 0.04 | 59/68/57/53/53 | 25/26/24/23/20 | 40.9 | 否 | 否 | 78.1 | 87.8 | 53.1 | 69.0 |
| **90** | **0.05** | **64/75/65/62/63** | **25/32/30/32/28** | **50.1** | 否 | 否 | **82.3** | **89.1** | **57.9** | **74.2** |
| 90 | 0.06 | 69/79/70/68/69 | 25/36/35/38/34 | 56.4 | 否 | 否 | 84.9 | 89.6 | 62.2 | 78.1 |
| 95 | 0.05 | 66/78/67/65/65 | 25/33/33/35/31 | 52.8 | 否 | 否 | 85.6 | 93.7 | 59.1 | 76.6 |
| 90 | 0.025 | 48/52/36/30/33 | 25/16/8/5/5 | 20.6 | 否 | **是** | 67.5 | 82.2 | — | — |

取 **target 90、k = 0.05**（`sleep_charge_per_stress_point` 从 0.025 提到 0.05）。判据与取舍：

- **短夜不再顶满**：未阻尼时各日峰值 65/93/87/86/87，取定后是 64/75/65/62/63，最高一天从 93 降到 79，
  没有一天还能到 85。触顶也不可能了——目标处充电项归零，上限只是天花板，不再是被钉住的收敛点。
- **不塌到底**：上一版用 floor 0.2 / 0.3 时 5 天里日最低会掉到 `min_level`（10-01 触到 5）；现在各日最低
  是 25–32，离底有 20 分以上余量。k 取 0.025 时同样触底（末值 20.6），所以 k 必须抬起来。
- **短夜与长夜分得开**：压力 15 这一档 4 小时到 82.3、8 小时到 89.1（8 小时贴近目标）；压力 25 这一档
  4 小时 57.9、8 小时 74.2，差 16.3。压力 15 那一档差距偏小是因为它本身就是最理想的夜，k 再大就贴齐了
  （k = 0.07 时差只剩 2.4）。
- **末值 50.1 落在 50–90 的下沿**，这是四个判据里最紧的一条：k 取 0.045 就掉到 46.0，超出区间；取 0.06
  能到 56.4，代价是压力 15 那档的 4h/8h 差从 6.8 收到 4.7。取 0.05 是两者之间的平衡点。
- **运营点处的等效速率回到社区锚点**：末值 50 附近、目标 90 时倍率约 0.47，压力 25 的等效速率约
  7.0 分/小时，落在本文 7–10 分/小时区间内。系数本身 0.05 高于锚点，是被阻尼抵消回来的。

局限与遗留：

- **只有 5 天数据**。峰值的绝对值取决于这段时间的日常压力与活动，k = 0.05 是在这 5 天上选出的一组默认值，
  不是长期标定；上线后应看长窗口再微调 `sleep_charge_per_stress_point`（它是唯一的快慢旋钮）。
- **积分不再是网格无关的**：速率随电量变，分段线性积分的和会随切分网格有网格级尾差（`curve_interval_minutes`
  取 1…60，末值相差 < 1%）。要让它与网格彻底无关，得按阻尼递推的闭式解逐段积分；这一步没做。

---

## 2026-12 GitHub 同类开源调研与 87 天实机标定附注

### 开源参考底座（7 个 GitHub 同类仓库）

针对 2026-10 调研留下的「缺少开源实现参照」空白，2026-12 补充检索并梳理了 7 个同类开源实现：`Hale-MTU/health-calculations`、`madebysan/battery`、`CorentinVernet/BodyBattery`、`WilliamWang1721/Health-Connect`、`nekodas-neko/TrainingAi_Open`、`majcheradam/whoop-formulas` 与 `Deekshith-Dade/fettle`。V2 模型从中吸收了五项核心机制：

- **28 天严格因果 Median + MAD 基线**：仅使用历史滑动窗口构建个人稳健基线，避免未来信息泄漏与离群夜污染。
- **Altini / `fettle` 副交感饱和保护**：低 HRV 若同步伴随低静息心率（RHR），不误判为急性疲劳。
- **双引擎运动耗电取最大**：并行计算 Banister TRIMP 负荷与活动卡路里 / Moore 2021 步频耗电，逐段取较大值以兼顾有无心率记录的运动场景。
- **缺测压力合成推算**：在原生压力读数缺测时，基于实时心率与 90 分钟 HRV 滑窗合成推算压力，显著填补监测空白。
- **对称三段解析闭式积分**：引入高饱和 $S=95$ 与低位缓降 $K=25$ 的三段解析闭式解，彻底消除分段线性积分的步长截断误差。

### 87 天实机离线回放标定（Huawei Band 11，2026-09-25 ～ 2026-12-21）

- **数据规模**：覆盖 87 天连续历史，含 70 个完整睡眠夜、64 晚手环自带基线、55 场运动（16,388 条运动心率）、3,503 条 rMSSD HRV、5,458 条压力记录与 18,187 条分钟级活动卡路里。
- **暴露并修复的 2 个关键缺陷**：
  1. **急性病期夜间高心率漏检**：在 `2026-11-11` ～ `11-13` 急性病期（夜间均心率 82/90/82 bpm、HRV 25/21/22 ms、呼吸率 18/21/20），仅依赖 HRV 与呼吸率乘子压制不足；引入夜间心率偏高乘子 $M_{\text{sleep\_hr}}$ 后，三晚晨起峰值由 V1 的 `73/79/80` 精准压降至 `31/33/30`，并在 `11-15` 康复夜自然回升至 `85`。
  2. **居家长摘表误判 `sync_gap`**：现网 V1 将 `coverage=missing` 的居家长摘表一律归入 `sync_gap`，87 天累计扣除 `-882` 分幻觉电量；V2 将其拆分为 `unworn_extended`（按 `0.008 分/分` 温和耗损，归类为 `unworn` 事件并计入估算分钟），消除摘表后的电量假崩溃。
- **宏观改善**：
  - 砸底贴 5 天数由 `34/87`（39%）降至 `14/87`（16%）；
  - 睡眠时长梯度（`<4.5h` vs `>7h`）由 `10.5` 拉开至 `16.5`（+57%）；
  - `stress_unavailable` 缺测由 `8,121` 分钟降至 `134` 分钟（-98.4%）；
  - `curve_interval_minutes` 在 1m vs 15m/60m 下末值差收敛至 $10^{-13}$ 级严格网格无关，彻底解决 2026-10 遗留的「5 天样本不足」与「非网格无关」两大问题。

完整架构与数学规格详见 [body-battery-v2-plan.md](body-battery-v2-plan.md) 与 [body-battery-v2-math-spec.md](body-battery-v2-math-spec.md)。
