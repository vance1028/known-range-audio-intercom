# 设备通讯与现场资料

各替身端口只监听本机。启动输出的 mode 分别采用 line（UTF-8 JSON 行）、binary（大端两字节长度和 UTF-8 JSON）和 udp（单报文 UTF-8 JSON）。TCP 连接的分块不等于消息边界，单条有效负载最长 16384 字节。UDP 首次接收设备推送之前发 op=listen。其他端可发 hello。每条请求带 id，设备回报 received 只确认接收，实际观测独立推送。history 可带 boot、after，读取设备当前代次保留的记录和最近收件确认，并报告是否有 gap。不同设备的启动周期与数据位置分别解释。

控制端用 JSON 行。advance 的 to 将模拟时钟前推并送出已有来件。inject 带 id（设备名）、kind 和 body，可发送新的原始观测。isolate、connect、restart、drop-reply 指定一个 id，分别用于模拟断接、重新接触、单设备启动以及丢失下条接收确认。requests 显示各设备真实收到的请求。台架不替运营人员决定物理结果。不同业务设备的 payload 见下列字段说明。

talk 含 handset、boot、room、chain、seq、codec、pcm。pawl 含 pedal、handset、active、at。audible 含 receiver、chain、from、to、confidence、stated。service 含 bay、call、device、reason、phase。通道 actual 由接收方独立确认，收到调频命令不是回讲。编码用合成 PCM16LE，段号可绕回，观测范围以槽位和 chain 判。 复述包含工位、处置动作及影响范围。话机的可懂信号只支持确认这一段，维修恢复凭据仍要根据现场回应。段内 pcm 只用来演练解码和向实际端交入样音，不设自然语音识别要求。
