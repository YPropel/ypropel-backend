"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.wrapWithUnsubscribe = wrapWithUnsubscribe;
const unsubscribeTokens_1 = require("../utils/unsubscribeTokens");
function wrapWithUnsubscribe(userId, html) {
    const token = (0, unsubscribeTokens_1.generateUnsubscribeToken)(userId);
    const link = `${process.env.FRONTEND_BASE_URL}/unsubscribe?token=${encodeURIComponent(token)}`;
    return `
    ${html}

    <hr />
    <p style="font-size:12px;color:#666;text-align:center;">
      You’re receiving this email because you have a YPropel account.<br />
      <a href="${link}">Unsubscribe</a>
    </p>
  `;
}
//# sourceMappingURL=emailTemplates.js.map