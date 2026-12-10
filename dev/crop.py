"""Dev-only: crop a screenshot to the top-left WxH (the iframe holding the HUD)."""
import sys
from PIL import Image

path, w, h = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
Image.open(path).crop((0, 0, w, h)).save(path)
