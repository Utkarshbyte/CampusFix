import os
import html
import smtplib
from email.message import EmailMessage
import requests


def is_email_configured() -> bool:
    if os.getenv("RESEND_API_KEY"):
        return True
    if os.getenv("SMTP_HOST") and os.getenv("SMTP_USER") and os.getenv("SMTP_PASS"):
        return True
    return False


def get_email_provider_label() -> str:
    if os.getenv("RESEND_API_KEY"):
        return "Resend API"
    if os.getenv("SMTP_HOST") and os.getenv("SMTP_USER") and os.getenv("SMTP_PASS"):
        return f"SMTP ({os.getenv('SMTP_HOST')})"
    return "Not configured"


def send_email_alert(
    to_email: str,
    issue_id: str,
    category: str,
    priority: str,
    location: str,
    description: str,
    college_name: str = "",
):
    if not to_email:
        print("Email alert skipped: no recipient email.")
        return

    subject = f"[{priority}] CampusFix #{issue_id}: {category} at {location}"
    college_line = f"College: {college_name}\n" if college_name else ""
    text_body = (
        f"New urgent campus issue reported.\n\n"
        f"Ticket: #{issue_id}\n"
        f"{college_line}"
        f"Priority: {priority}\n"
        f"Category: {category}\n"
        f"Location: {location}\n"
        f"Details: {description}\n"
    )
    html_body = (
        f"<div style='font-family:sans-serif;max-width:560px;line-height:1.5;color:#1d2130'>"
        f"<h2 style='margin:0 0 12px'>Urgent CampusFix Issue #{html.escape(issue_id)}</h2>"
        f"<p style='margin:0 0 12px'><strong>Priority:</strong> {html.escape(priority)}</p>"
        f"{f'<p style=\"margin:0 0 8px\"><strong>College:</strong> {html.escape(college_name)}</p>' if college_name else ''}"
        f"<p style='margin:0 0 8px'><strong>Category:</strong> {html.escape(category)}</p>"
        f"<p style='margin:0 0 8px'><strong>Location:</strong> {html.escape(location)}</p>"
        f"<p style='margin:0 0 16px'><strong>Details:</strong> {html.escape(description)}</p>"
        f"<hr style='border:0;border-top:1px solid #e3e1d9'>"
        f"<p style='font-size:12px;color:#565b69'>Sent by CampusFix</p>"
        f"</div>"
    )

    resend_key = os.getenv("RESEND_API_KEY")
    if resend_key:
        from_addr = os.getenv("RESEND_FROM", "CampusFix <onboarding@resend.dev>")
        try:
            res = requests.post(
                "https://api.resend.com/emails",
                headers={
                    "Authorization": f"Bearer {resend_key}",
                    "Content-Type": "application/json",
                },
                json={
                    "from": from_addr,
                    "to": [to_email],
                    "subject": subject,
                    "text": text_body,
                    "html": html_body,
                },
                timeout=10,
            )
            print(f"Resend email status: {res.status_code}")
        except Exception as e:
            print(f"Resend email failed ({type(e).__name__})")
        return

    smtp_host = os.getenv("SMTP_HOST")
    smtp_user = os.getenv("SMTP_USER")
    smtp_pass = os.getenv("SMTP_PASS")
    if smtp_host and smtp_user and smtp_pass:
        smtp_port = int(os.getenv("SMTP_PORT", "587"))
        from_addr = os.getenv("SMTP_FROM", smtp_user)
        msg = EmailMessage()
        msg["Subject"] = subject
        msg["From"] = from_addr
        msg["To"] = to_email
        msg.set_content(text_body)
        msg.add_alternative(html_body, subtype="html")
        try:
            with smtplib.SMTP(smtp_host, smtp_port, timeout=10) as server:
                server.starttls()
                server.login(smtp_user, smtp_pass)
                server.send_message(msg)
            print("SMTP email sent")
        except Exception as e:
            print(f"SMTP email failed ({type(e).__name__})")
        return

    print("Email alert skipped: RESEND_API_KEY or SMTP credentials not configured.")
