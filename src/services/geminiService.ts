export function resetZoyaSession() {
  // Chat history is managed cleanly on each request via sliding window memory.
}

export async function getZoyaResponse(
  prompt: string,
  history: { sender: "user" | "zoya"; text: string }[] = []
): Promise<string> {
  try {
    const response = await fetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt, history }),
    });

    const data = await response.json();
    if (!response.ok) {
      throw new Error(data?.error || `Chat request failed (${response.status})`);
    }

    return data.text || "अरे, एक सेकंड मेरा ध्यान भटक गया... फिर से बोलो ना?";
  } catch (error: any) {
    console.error("Chat Error:", error);
    return error?.message
      ? `उफ्फ, कुछ गड़बड़ हो गई: ${error.message}`
      : "उफ्फ, मेरा दिमाग एक सेकंड के लिए अटक गया 😭 एक बार फिर से बोलो प्लीज़!";
  }
}

export async function getZoyaAudio(text: string): Promise<string | null> {
  try {
    const response = await fetch("/api/tts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
    });

    if (!response.ok) {
      const errData = await response.json().catch(() => ({}));
      console.error("TTS Error:", errData?.error || response.status);
      return null;
    }

    const data = await response.json();
    return data?.audio || null;
  } catch (error) {
    console.error("TTS Error:", error);
    return null;
  }
}
