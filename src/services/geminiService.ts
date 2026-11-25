import { GoogleGenAI } from "@google/genai";
import { ZOYA_SYSTEM_INSTRUCTION } from "./zoyaPersona";

let chatSession: any = null;

export function resetZoyaSession() {
  chatSession = null;
}

export async function getZoyaResponse(
  prompt: string,
  history: { sender: "user" | "zoya"; text: string }[] = []
): Promise<string> {
  try {
    const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

    if (!chatSession) {
      // SLIDING WINDOW MEMORY: Keep last 20 messages for context
      const recentHistory = history.slice(-20);

      let formattedHistory: any[] = [];
      let currentRole = "";
      let currentText = "";

      for (const msg of recentHistory) {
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

      try {
        chatSession = ai.chats.create({
          model: "gemini-3.8-flash",
          config: {
            systemInstruction: ZOYA_SYSTEM_INSTRUCTION,
          },
          history: formattedHistory,
        });
      } catch (err) {
        console.warn("Falling back to gemini-3.1-flash-lite-preview", err);
        chatSession = ai.chats.create({
          model: "gemini-3.1-flash-lite-preview",
          config: {
            systemInstruction: ZOYA_SYSTEM_INSTRUCTION,
          },
          history: formattedHistory,
        });
      }
    }

    const response = await chatSession.sendMessage({ message: prompt });
    return response.text || "Wait, my thoughts just wandered off. Say that again?";
  } catch (error) {
    console.error("Gemini Error:", error);
    // Try single generateContent fallback if chatSession had a stale context error
    try {
      const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
      const fallbackResponse = await ai.models.generateContent({
        model: "gemini-3.8-flash",
        contents: prompt,
        config: {
          systemInstruction: ZOYA_SYSTEM_INSTRUCTION,
        },
      });
      if (fallbackResponse.text) {
        return fallbackResponse.text;
      }
    } catch (fallbackError) {
      console.error("Fallback Gemini Error:", fallbackError);
    }
    return "Uff, my brain froze for a second 😭 Ek baar firse bolo please!";
  }
}

export async function getZoyaAudio(text: string): Promise<string | null> {
  try {
    const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
    
    // Attempt with recommended TTS model first
    try {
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
      const data = response.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
      if (data) return data;
    } catch (e) {
      console.warn("TTS fallback to gemini-2.5-flash-preview-tts", e);
    }

    const response = await ai.models.generateContent({
      model: "gemini-2.5-flash-preview-tts",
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
    return response.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data || null;
  } catch (error) {
    console.error("TTS Error:", error);
    return null;
  }
}


