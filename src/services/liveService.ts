export class LiveSessionManager {
  private ws: WebSocket | null = null;
  private audioContext: AudioContext | null = null;
  private mediaStream: MediaStream | null = null;
  private processor: ScriptProcessorNode | null = null;
  private source: MediaStreamAudioSourceNode | null = null;

  // Audio playback state
  private playbackContext: AudioContext | null = null;
  private nextPlayTime: number = 0;
  private isPlaying: boolean = false;
  public isMuted: boolean = false;
  private isStopped: boolean = false;

  // Transcription buffers per turn
  private currentUserTranscript: string = "";
  private currentZoyaTranscript: string = "";

  public onStateChange: (state: "idle" | "listening" | "processing" | "speaking") => void = () => {};
  public onMessage: (sender: "user" | "zoya", text: string) => void = () => {};
  public onCommand: (url: string) => void = () => {};
  public onError: (message: string) => void = () => {};

  async start() {
    this.isStopped = false;
    this.onStateChange("processing");

    // 1. Request microphone first so permission errors are cleanly surfaced to App.tsx
    const AudioContextClass = window.AudioContext || (window as any).webkitAudioContext;
    this.audioContext = new AudioContextClass({ sampleRate: 16000 });
    this.playbackContext = new AudioContextClass({ sampleRate: 24000 });
    this.nextPlayTime = this.playbackContext.currentTime;

    try {
      this.mediaStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          sampleRate: 16000,
          echoCancellation: true,
          noiseSuppression: true,
        },
      });
    } catch (micError) {
      this.stop();
      throw micError;
    }

    if (this.audioContext.state === "suspended") {
      await this.audioContext.resume();
    }
    if (this.playbackContext.state === "suspended") {
      await this.playbackContext.resume();
    }

    // 2. Connect to our server-side Live API WebSocket bridge
    const wsProtocol = window.location.protocol === "https:" ? "wss:" : "ws:";
    const wsUrl = `${wsProtocol}//${window.location.host}/api/live`;
    const ws = new WebSocket(wsUrl);
    this.ws = ws;

    this.source = this.audioContext.createMediaStreamSource(this.mediaStream);
    this.processor = this.audioContext.createScriptProcessor(4096, 1, 1);

    this.processor.onaudioprocess = (e) => {
      if (this.isStopped || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;

      const inputData = e.inputBuffer.getChannelData(0);
      const pcm16 = new Int16Array(inputData.length);
      for (let i = 0; i < inputData.length; i++) {
        const s = Math.max(-1, Math.min(1, inputData[i]));
        pcm16[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
      }

      const bytes = new Uint8Array(pcm16.buffer);
      let binary = "";
      for (let i = 0; i < bytes.byteLength; i++) {
        binary += String.fromCharCode(bytes[i]);
      }
      const base64Data = btoa(binary);

      this.ws.send(JSON.stringify({ type: "audio", data: base64Data }));
    };

    this.source.connect(this.processor);
    this.processor.connect(this.audioContext.destination);

    ws.onmessage = (event) => {
      try {
        const msg = JSON.parse(event.data) as {
          type?: string;
          data?: string;
          text?: string;
          url?: string;
          message?: string;
        };

        switch (msg.type) {
          case "open":
            if (!this.isStopped) {
              this.onStateChange("listening");
            }
            break;

          case "audio":
            if (msg.data && !this.isStopped) {
              this.onStateChange("speaking");
              this.playAudioChunk(msg.data);
            }
            break;

          case "interrupted":
            this.stopPlayback();
            this.flushZoyaTranscript();
            if (!this.isStopped) {
              this.onStateChange("listening");
            }
            break;

          case "inputTranscript":
            if (msg.text) {
              this.currentUserTranscript += msg.text;
            }
            break;

          case "outputTranscript":
            if (msg.text) {
              this.flushUserTranscript();
              this.currentZoyaTranscript += msg.text;
            }
            break;

          case "turnComplete":
            this.flushUserTranscript();
            this.flushZoyaTranscript();
            if (!this.isPlaying && !this.isStopped) {
              this.onStateChange("listening");
            }
            break;

          case "command":
            if (msg.url) {
              this.onCommand(msg.url);
            }
            break;

          case "error":
            console.error("Live API Error:", msg.message || "Unknown Live API error");
            this.onError(msg.message || "Live API error");
            this.stop();
            break;

          case "close":
            this.stop();
            break;
        }
      } catch (err) {
        console.error("Error parsing Live API server message:", err);
      }
    };

    ws.onerror = (err) => {
      console.error("WebSocket Error:", err);
      this.onError("WebSocket connection error");
      this.stop();
    };

    ws.onclose = () => {
      if (!this.isStopped) {
        this.stop();
      }
    };
  }

  private flushUserTranscript() {
    const trimmed = this.currentUserTranscript.trim();
    if (trimmed) {
      this.onMessage("user", trimmed);
      this.currentUserTranscript = "";
    }
  }

  private flushZoyaTranscript() {
    const trimmed = this.currentZoyaTranscript.trim();
    if (trimmed) {
      this.onMessage("zoya", trimmed);
      this.currentZoyaTranscript = "";
    }
  }

  private playAudioChunk(base64Data: string) {
    if (!this.playbackContext || this.isMuted) return;

    try {
      const binaryString = atob(base64Data);
      const len = binaryString.length;
      const bytes = new Uint8Array(len);
      for (let i = 0; i < len; i++) {
        bytes[i] = binaryString.charCodeAt(i);
      }
      const buffer = new Int16Array(bytes.buffer);
      const audioBuffer = this.playbackContext.createBuffer(1, buffer.length, 24000);
      const channelData = audioBuffer.getChannelData(0);
      for (let i = 0; i < buffer.length; i++) {
        channelData[i] = buffer[i] / 32768.0;
      }

      const source = this.playbackContext.createBufferSource();
      source.buffer = audioBuffer;
      source.connect(this.playbackContext.destination);

      const currentTime = this.playbackContext.currentTime;
      if (this.nextPlayTime < currentTime) {
        this.nextPlayTime = currentTime;
      }

      source.start(this.nextPlayTime);
      this.nextPlayTime += audioBuffer.duration;
      this.isPlaying = true;

      source.onended = () => {
        if (
          !this.isStopped &&
          this.playbackContext &&
          this.playbackContext.currentTime >= this.nextPlayTime - 0.1
        ) {
          this.isPlaying = false;
          this.onStateChange("listening");
        }
      };
    } catch (e) {
      console.error("Error playing chunk", e);
    }
  }

  private stopPlayback() {
    if (this.playbackContext) {
      this.playbackContext.close().catch(() => {});
      const AudioContextClass = window.AudioContext || (window as any).webkitAudioContext;
      this.playbackContext = new AudioContextClass({ sampleRate: 24000 });
      this.nextPlayTime = this.playbackContext.currentTime;
      this.isPlaying = false;
    }
  }

  stop() {
    if (this.isStopped) return;
    this.isStopped = true;

    this.flushUserTranscript();
    this.flushZoyaTranscript();

    if (this.processor) {
      this.processor.disconnect();
      this.processor = null;
    }
    if (this.source) {
      this.source.disconnect();
      this.source = null;
    }
    if (this.mediaStream) {
      this.mediaStream.getTracks().forEach((t) => t.stop());
      this.mediaStream = null;
    }
    if (this.audioContext) {
      this.audioContext.close().catch(() => {});
      this.audioContext = null;
    }
    if (this.playbackContext) {
      this.playbackContext.close().catch(() => {});
      this.playbackContext = null;
    }
    this.isPlaying = false;

    if (this.ws) {
      if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
        this.ws.close();
      }
      this.ws = null;
    }

    this.onStateChange("idle");
  }

  sendText(text: string) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: "text", text }));
    }
  }
}
