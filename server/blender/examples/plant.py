# potted plant, 130 mm high: a pot (lathe), soil, a bent stem with leaves (flat limbs) and a flower
pot = lathe("pot", [(0,0),(24,0),(30,40),(33,40),(33,46),(0,46)], color="orange")
soil = cylinder("soil", (0,0,40), (0,0,47), 29, color="brown")
stem = limb("stem", [(0,0,44),(3,2,80),(-2,0,110),(0,-2,122)], [3,2.5,2,2], "green")
leaves = [limb("leaf", [(0,0,z),(12*s,-2,z+6),(26*s,-4,z+4)], [1,6,0.5], "green", flat=0.25) for z, s in ((58,1),(72,-1),(88,1),(100,-1))]
flower = ball("flower", (0,-3,124), (16,10,16), "yellow")
petals = [limb("petal", [(0,-3,124),(12*cos(a),-4,124+12*sin(a))], [2,5], "pink", flat=0.3) for a in [i * pi / 3 for i in range(6)]]
plant = blend("plant", pot, soil, stem, leaves, flower, petals, soft=0.8)
