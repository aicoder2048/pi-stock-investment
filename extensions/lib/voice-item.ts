export type VoiceItem = {
  kind: "research" | "decision" | "alert" | "answer";
  brief: string;
  full: string;
  changed?: boolean;
};

export const voiceEvent = "atw:voice-item";
export type VoiceEvent = { sessionId: string; item: VoiceItem };
