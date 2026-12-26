import os
import base64
import requests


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
        if photo_b64 and "," in photo_b64:
            # Strip base64 metadata prefix (e.g. data:image/jpeg;base64,...)
            raw_b64 = photo_b64.split(",", 1)[1]
            img_bytes = base64.b64decode(raw_b64)

            url = f"https://api.telegram.org/bot{token}/sendPhoto"
            files = {"photo": ("hazard.jpg", img_bytes, "image/jpeg")}
            data = {"chat_id": chat_id, "caption": caption}
            res = requests.post(url, data=data, files=files, timeout=10)
        else:
            url = f"https://api.telegram.org/bot{token}/sendMessage"
            res = requests.post(url, json={"chat_id": chat_id, "text": caption}, timeout=10)

        print(f"Telegram status: {res.status_code}")
    except Exception as e:
        print(f"Telegram alert error: {e}")
