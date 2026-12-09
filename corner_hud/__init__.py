"""Corner HUD - Lightweight Linux GTK3/WebKit2GTK corner & edge HUD widget."""

__version__ = "0.5.0"


def build_revision() -> str:
    """Git revision this copy was built from, or 'source' when run from a checkout."""
    from pathlib import Path

    stamp = Path(__file__).resolve().parent / "BUILD"
    try:
        return stamp.read_text(encoding="utf-8").strip() or "unknown"
    except OSError:
        return "source"
