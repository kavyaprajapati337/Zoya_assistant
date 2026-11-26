import "dotenv/config";
import express from "express";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer, WebSocket } from "ws";
import { GoogleGenAI, Modality, Type } from "@google/genai";
import type { LiveServerMessage } from "@google/genai";
import { ZOYA_SYSTEM_INSTRUCTION } from "./src/services/zoyaPersona.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;

function getAiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY is not configured in environment variables.");
  }
  return new GoogleGenAI({
    apiKey,
    apiVersion: "v1beta",
    httpOptions: {
      apiVersion: "v1beta",
      headers: {
        "User-Agent": "aistudio-build",
      },
    },
  });
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: "10mb" }));

  // Health check
  app.get("/api/health", (_req, res) => {
    res.json({ ok: true });
  });

  // Text chat endpoint
  app.post("/api/chat", async (req, res) => {
    try {
      const { prompt, history = [] } = req.body as {
        prompt?: string;
        history?: { sender: "user" | "zoya"; text: string }[];
      };

      if (!prompt || typeof prompt !== "string" || !prompt.trim()) {
        res.status(400).json({ error: "Prompt is required." });
        return;
      }

      const ai = getAiClient();

      // Sliding window memory: keep last 20 messages
      const recentHistory = Array.isArray(history) ? history.slice(-20) : [];
      const formattedHistory: Array<{ role: "user" | "model"; parts: Array<{ text: string }> }> = [];
      let currentRole: "user" | "model" | "" = "";
      let currentText = "";

      for (const msg of recentHistory) {
        if (!msg || typeof msg.text !== "string" || !msg.text.trim()) continue;
        const role = msg.sender === "user" ? "user" : "model";
        if (role === currentRole) {
          currentText += "\n" + msg.text;
        } else {
          if (currentRole !== "") {
            formattedHistory.push({ role: currentRole, parts: [{ text: currentText }] });
          }
          currentRole = role;
          currentText = msg.text;
        }
      }
      if (currentRole !== "") {
        formattedHistory.push({ role: currentRole, parts: [{ text: currentText }] });
      }
      if (formattedHistory.length > 0 && formattedHistory[0].role !== "user") {
        formattedHistory.shift();
      }

      const modelsToTry = ["gemini-4-hydrogen", "gemini-4-hydrogen", "gemini-3.1-flash-lite"];
      let response: any = null;
      let lastError: any = null;

      for (let i = 0; i < modelsToTry.length; i++) {
        try {
          const chat = ai.chats.create({
            model: modelsToTry[i],
            config: {
              systemInstruction: ZOYA_SYSTEM_INSTRUCTION,
            },
            history: formattedHistory,
          });
          response = await chat.sendMessage({ message: prompt });
          break;
        } catch (err: any) {
          lastError = err;
          const status = err?.status;
          const msg = String(err?.message || "");
          const isTransient = status === 503 || status === 429 || msg.includes("503") || msg.includes("UNAVAILABLE");
          if (!isTransient || i === modelsToTry.length - 1) {
            throw err;
          }
          await new Promise((r) => setTimeout(r, 500 * (i + 1)));
        }
      }

      if (!response) {
        throw lastError || new Error("Failed to generate Zoya response.");
      }

      res.json({
        text: response.text || "Wait, my thoughts just wandered off. Say that again?",
      });
    } catch (error: any) {
      console.error("Chat API Error:", error);
      const status = typeof error?.status === "number" ? error.status : 500;
      res.status(status).json({
        error: error?.message || "Failed to generate Zoya response.",
      });
    }
  });

  // Text-to-Speech endpoint
  app.post("/api/tts", async (req, res) => {
    try {
      const { text } = req.body as { text?: string };
      if (!text || typeof text !== "string" || !text.trim()) {
        res.status(400).json({ error: "Text is required." });
        return;
      }

      const ai = getAiClient();
      const response = await ai.models.generateContent({
        model: "gemini-3.8-flash-lite-tts",
        contents: [{ parts: [{ text }] }],
        config: {
          responseModalities: ["AUDIO"],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName: "Kore" },
            },
          },
        },
      });

      const audio = response.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data || null;
      if (!audio) {
        res.status(502).json({ error: "No audio returned by TTS model." });
        return;
      }

      res.json({ audio });
    } catch (error: any) {
      console.error("TTS API Error:", error);
      const status = typeof error?.status === "number" ? error.status : 500;
      res.status(status).json({
        error: error?.message || "Failed to synthesize speech.",
      });
    }
  });

  // Frontend middleware / static serving
  if (process.env.NODE_ENV !== "production") {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, "dist");
    app.use(express.static(distPath));
    app.get("*", (_req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  const server = http.createServer(app);
  const wss = new WebSocketServer({ noServer: true });

  server.on("upgrade", (request, socket, head) => {
    try {
      const url = new URL(request.url || "/", `http://${request.headers.host || "localhost"}`);
      if (url.pathname === "/api/live") {
        wss.handleUpgrade(request, socket, head, (ws) => {
          wss.emit("connection", ws, request);
        });
      }
    } catch (err) {
      console.error("WebSocket upgrade error:", err);
      socket.destroy();
    }
  });

  wss.on("connection", async (clientWs: WebSocket) => {
    let liveSession: any = null;
    let isClosing = false;
    let hasSentOpen = false;
    const pendingInputs: Array<{ type: "audio" | "text"; data: string }> = [];

    const safeSend = (payload: Record<string, unknown>) => {
      if (payload.type === "open") {
        if (hasSentOpen) return;
        hasSentOpen = true;
      }
      if (clientWs.readyState === WebSocket.OPEN) {
        clientWs.send(JSON.stringify(payload));
      }
    };

    try {
      const ai = getAiClient();

      liveSession = await ai.live.connect({
        model: "gemini-3.8-live",
        config: {
          responseModalities: [Modality.AUDIO],
          speechConfig: {
            voiceConfig: { prebuiltVoiceConfig: { voiceName: "Kore" } },
          },
          systemInstruction: ZOYA_SYSTEM_INSTRUCTION,
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          tools: [
            {
              functionDeclarations: [
                {
                  name: "executeBrowserAction",
                  description:
                    "Open a website or perform a browser action (like opening YouTube, Spotify, or WhatsApp). Call this when the user asks to open a site, play a song, or send a message.",
                  parameters: {
                    type: Type.OBJECT,
                    properties: {
                      actionType: {
                        type: Type.STRING,
                        description: "Type of action: 'open', 'youtube', 'spotify', 'whatsapp'",
                      },
                      query: {
                        type: Type.STRING,
                        description: "The search query, website name, or message content.",
                      },
                      target: {
                        type: Type.STRING,
                        description: "The target phone number for WhatsApp, if applicable.",
                      },
                    },
                    required: ["actionType", "query"],
                  },
                },
              ],
            },
          ],
        },
        callbacks: {
          onopen: () => {
            safeSend({ type: "open" });
          },
          onmessage: (message: LiveServerMessage) => {
            const content = message.serverContent;

            // Audio chunks
            for (const part of content?.modelTurn?.parts ?? []) {
              if (part.inlineData?.data) {
                safeSend({ type: "audio", data: part.inlineData.data });
              }
            }

            // Interruption
            if (content?.interrupted) {
              safeSend({ type: "interrupted" });
            }

            // Input & Output Transcriptions
            if (content?.inputTranscription?.text) {
              safeSend({ type: "inputTranscript", text: content.inputTranscription.text });
            }
            if (content?.outputTranscription?.text) {
              safeSend({ type: "outputTranscript", text: content.outputTranscription.text });
            }
            if (content?.turnComplete) {
              safeSend({ type: "turnComplete" });
            }

            // Tool calls
            const functionCalls = message.toolCall?.functionCalls;
            if (functionCalls && functionCalls.length > 0) {
              for (const call of functionCalls) {
                if (call.name === "executeBrowserAction") {
                  const args = (call.args || {}) as {
                    actionType?: string;
                    query?: string;
                    target?: string;
                  };
                  const query = args.query || "";
                  let url = "";
                  if (args.actionType === "youtube") {
                    url = `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`;
                  } else if (args.actionType === "spotify") {
                    url = `https://open.spotify.com/search/${encodeURIComponent(query)}`;
                  } else if (args.actionType === "whatsapp") {
                    url = `https://web.whatsapp.com/send?phone=${args.target || ""}&text=${encodeURIComponent(query)}`;
                  } else {
                    let website = query.replace(/\s+/g, "");
                    if (website && !website.includes(".")) website += ".com";
                    if (website) {
                      url = `https://www.${website}`;
                    }
                  }

                  if (url) {
                    safeSend({ type: "command", url });
                  }

                  liveSession?.sendToolResponse({
                    functionResponses: [
                      {
                        name: call.name,
                        id: call.id,
                        response: { result: "Action executed successfully in the browser." },
                      },
                    ],
                  });
                }
              }
            }
          },
          onclose: () => {
            if (!isClosing) {
              isClosing = true;
              safeSend({ type: "close" });
              if (clientWs.readyState === WebSocket.OPEN) {
                clientWs.close();
              }
            }
          },
          onerror: (err: any) => {
            console.error("Gemini Live API Error:", err);
            safeSend({
              type: "error",
              message: err?.message || "Live API connection error.",
            });
            if (!isClosing) {
              isClosing = true;
              if (clientWs.readyState === WebSocket.OPEN) {
                clientWs.close();
              }
            }
          },
        },
      });

      // Notify client that session is ready (in case onopen fired synchronously or before connect resolved)
      safeSend({ type: "open" });

      // Flush any inputs received while connecting
      while (pendingInputs.length > 0 && liveSession) {
        const item = pendingInputs.shift()!;
        if (item.type === "audio") {
          liveSession.sendRealtimeInput({
            audio: { data: item.data, mimeType: "audio/pcm;rate=16000" },
          });
        } else {
          liveSession.sendRealtimeInput({ text: item.data });
        }
      }
    } catch (err: any) {
      console.error("Failed to connect to Gemini Live API:", err);
      safeSend({
        type: "error",
        message: err?.message || "Failed to connect to Gemini Live API.",
      });
      if (clientWs.readyState === WebSocket.OPEN) {
        clientWs.close();
      }
      return;
    }

    clientWs.on("message", (raw) => {
      try {
        const msg = JSON.parse(raw.toString()) as {
          type?: string;
          data?: string;
          text?: string;
        };

        if (msg.type === "audio" && typeof msg.data === "string") {
          if (liveSession) {
            liveSession.sendRealtimeInput({
              audio: { data: msg.data, mimeType: "audio/pcm;rate=16000" },
            });
          } else {
            pendingInputs.push({ type: "audio", data: msg.data });
          }
        } else if (msg.type === "text" && typeof msg.text === "string") {
          if (liveSession) {
            liveSession.sendRealtimeInput({ text: msg.text });
          } else {
            pendingInputs.push({ type: "text", data: msg.text });
          }
        }
      } catch (err) {
        console.error("Error forwarding client message to Live API:", err);
      }
    });

    clientWs.on("close", () => {
      isClosing = true;
      if (liveSession) {
        try {
          liveSession.close();
        } catch {
          // ignore close errors
        }
        liveSession = null;
      }
    });
  });

  server.listen(PORT, "0.0.0.0", () => {
    console.log(`Zoya server running on http://0.0.0.0:${PORT}`);
  });
}

startServer();
