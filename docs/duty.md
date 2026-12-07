# 值班员本地服务（维修协调）

值班服务把领域状态机接到真实联机的替身设备上：按台架地址连接两处替身话机、脚踏与维修台，断线自动重连并用 history 追平。启动：`node tools/duty.mjs <台架地址.json> [现场资料.json]`，输出一行 `{"api": <port>}`。API 与设备无关，用 JSON 行（UTF-8，每条带 id），响应 `type: result` 或 `type: error`（带 error 代码与 details）。呼叫对象是合成工位，不连接真实工厂设备。

## 观测入库

talk、pawl、audible、service 四类推送分别入库。脚踏按下、选到通道、已听见口令、操作员读回是独立事件，互不阻塞、各自记录。段以话机自报代次归流：段号按 sequenceMod 绕回不算缺口，跳号记 gap；旧机在同一频段重播此前的问答（自报代次落后或段号重复）只标记 replay，不当作新内容。audible 的 confidence 达到 requireConfidence 才算现场回读校核通过；工位移进防尘罩（cover）后，只认罩内新鲜的回读，此前的区间标记 needsReverify。不同设备的观测到岸顺序不定，机号归属可能在观测之后才登记，确认一律按当前资料现算。断线重连后 history 报 gap 时，漏掉的一句只记 missed，不拿相似机声补。

## 值班员动作

open-call（新工位新来件重新发起）、transfer（转接通道，已确证的设备段保留）、select-channel、readback（读回须含 bay/action/scope）、review、close（须读回+现场确认+复核通过）、hold/release、cover、confirm（记录接收方实际确认，路由限 local/reserve/wired）、recover、handover、annotate、plan。已交班的呼叫保留实际原录（recording 可查），annotate 允许事后追加错听说明，但不重写已做的动作。被 desk 置 held 的呼叫，在实际读回与现场确认齐备时依真实读回自动撤销暂停。

## 通道规划

plan 按 fixtures 的死线核算两条路径：保住邻班频道（inspectionUse）、原班改定向有线话机（wiredAt）迟后 replyMin 复述；或把原呼叫移进高可懂频道（confirmUse）、邻班等基站释放。已确证则决策 release、先交该呼叫。apply: true 时按决策执行转接。

## 办公室视图与恢复凭据

tickets 给出同一张新挂单：哪些能继续用（canContinue）、仍待谁答复（awaiting）、带日期的正常启用回执（receipt）。recover 签发恢复凭据前，必须有资格接收方（qualifiedReceivers）在许可路由、当前代次、罩内新鲜的条件下，对机号和处置范围作出实际确认；即使录音在另一端完整可听也不能替代，台架不观测有效载荷 CRC。设备重启后旧代次的确认失效，须在新代次上另作一次联络，contacts 按代次区分保留。

## 中心失联

open/readback/close/recover/release 五类动作在本地先生效，再写入维修台；中心失联时排队，恢复后按原编号补投（台架按编号去重），desk-queue 可查。可选中心上行（startDuty 的 center 参数）把审核记录实时同步给办公室，断连期间积压、重连后按序补发，center-status 可查。本地动作从不因中心失联而阻塞。
