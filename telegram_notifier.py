import os
import re
import base64
import binascii
import requests

_DATA_URI_RE = re.compile(r"^data:(image/(?:jpeg|jpg|png|webp|gif));base64,(.+)$", re.DOTALL | re.IGNORECASE)
_MIME_EXT = {
    "image/jpeg": "jpg",
    "image/jpg": "jpg",
    "image/png": "png",
    "image/webp": "webp",
    "image/gif": "gif",
}


def send_telegram_alert(issue_id: str, category: str, priority: str, location: str, description: str, photo_b64: str = None, chat_id: str = None):
    token = os.getenv("TELEGRAM_BOT_TOKEN")
    chat_id = chat_id or os.getenv("TELEGRAM_CHAT_ID")

    if not token or not chat_id:
        print("Telegram alert skipped: TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID not configured.")
        return

    caption = (
        f"🚨 NEW CAMPUS ISSUE #{issue_id}\n"
        f"━━━━━━━━━━━━━━━━━━\n"
        f"⚠️ Priority: {priority}\n"
        f"📂 Category: {category}\n"
        f"📍 Location: {location}\n"
        f"📝 Details: {description}"
    )

    try:
        img_bytes = None
        mime_type = None
        ext = None
        if photo_b64:
            match = _DATA_URI_RE.match(photo_b64.strip())
            if match:
                raw_mime = match.group(1).lower()
                raw_b64 = match.group(2).strip()
                try:
                    img_bytes = base64.b64decode(raw_b64, validate=True)
                    mime_type = "image/jpeg" if raw_mime == "image/jpg" else raw_mime
                    ext = _MIME_EXT[raw_mime]
                except (binascii.Error, ValueError):
                    img_bytes = None

        if img_bytes and mime_type and ext:
            url = f"https://api.telegram.org/bot{token}/sendPhoto"
            files = {"photo": (f"hazard.{ext}", img_bytes, mime_type)}
            data = {"chat_id": chat_id, "caption": caption}
            res = requests.post(url, data=data, files=files, timeout=10)
        else:
            url = f"https://api.telegram.org/bot{token}/sendMessage"
            res = requests.post(url, json={"chat_id": chat_id, "text": caption}, timeout=10)

        print(f"Telegram status: {res.status_code}")
    except Exception as e:
        print(f"Telegram alert failed ({type(e).__name__})")
