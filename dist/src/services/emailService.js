"use strict";
// src/services/emailService.ts
// Clean version using ONLY Nodemailer (utils/sendEmail.ts)
Object.defineProperty(exports, "__esModule", { value: true });
exports.sendEmail = sendEmail;
const sendEmail_1 = require("../../utils/sendEmail");
/**
 * Sends an email using the Nodemailer wrapper in utils/sendEmail.ts
 * This keeps a clean separation and allows for templates later.
 */
async function sendEmail(to, subject, html) {
    try {
        await (0, sendEmail_1.sendEmail)(to, subject, html);
        console.log(`Email sent to ${to}`);
    }
    catch (err) {
        console.error("Failed to send email:", err);
        throw err;
    }
}
//# sourceMappingURL=emailService.js.map