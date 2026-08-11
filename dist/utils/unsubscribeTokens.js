"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.generateUnsubscribeToken = generateUnsubscribeToken;
exports.verifyUnsubscribeToken = verifyUnsubscribeToken;
const jsonwebtoken_1 = __importDefault(require("jsonwebtoken"));
const UNSUBSCRIBE_SECRET = process.env.UNSUBSCRIBE_SECRET;
function generateUnsubscribeToken(userId) {
    return jsonwebtoken_1.default.sign({ userId, scope: "email_unsubscribe" }, UNSUBSCRIBE_SECRET, { expiresIn: "90d" });
}
function verifyUnsubscribeToken(token) {
    const payload = jsonwebtoken_1.default.verify(token, UNSUBSCRIBE_SECRET);
    if (payload.scope !== "email_unsubscribe") {
        throw new Error("Invalid unsubscribe token");
    }
    return { userId: payload.userId };
}
//# sourceMappingURL=unsubscribeTokens.js.map