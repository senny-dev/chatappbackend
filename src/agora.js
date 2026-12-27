import { RtcTokenBuilder, RtcRole } from "agora-token";

// 通話用トークン（有効1時間）。証明書はsecretに置く
export function buildAgoraToken(env, channel) {
  const expire = Math.floor(Date.now() / 1000) + 3600;
  return RtcTokenBuilder.buildTokenWithUid(
    env.AGORA_APP_ID,
    env.AGORA_APP_CERT,
    channel,
    0,
    RtcRole.PUBLISHER,
    expire
  );
}
