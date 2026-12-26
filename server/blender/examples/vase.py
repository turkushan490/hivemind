# vase (a lathe shape), 160 mm high, hollow with a 3 mm wall, open at the top, with a raised band
vase = lathe("vase", [(0,0),(34,0),(40,10),(46,45),(42,90),(26,125),(22,145),(28,160),(0,160)], color="teal")
hollow(vase, 3)
band = ring("band", (0,0,60), 46, 4, "gold")
vase = join("vase", vase, band)
