// Direct reports are sent serially; wait for the frame rather than polling a shared queue.
// 直报按序发送，直接等待当前响应帧，不轮询共享队列。
export async function sendAgentFrame(ws, message) {
  let timer;
  let onMessage, onClose;
  try {
    const data = await new Promise((resolve, reject) => {
      onMessage = event => resolve(event.data);
      onClose = event => reject(new Error('Agent WebSocket closed before reply: ' + event.code));
      ws.addEventListener('message', onMessage);
      ws.addEventListener('close', onClose);
      timer = setTimeout(() => reject(new Error('No Agent WebSocket reply for ' + message.method)), 10000);
      ws.send(JSON.stringify(message));
    });
    return JSON.parse(data);
  } finally {
    clearTimeout(timer);
    ws.removeEventListener('message', onMessage);
    ws.removeEventListener('close', onClose);
  }
}
