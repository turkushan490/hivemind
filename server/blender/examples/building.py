# small house, 100 mm wide: walls, a pitched roof, a door, windows and a chimney (technical: join, cut)
walls = box("walls", (-50,50), (-35,35), (0,55), "beige")
# a gable roof: a triangle drawn flat, stood up (turn turns about the part's own middle), then moved onto the walls, 1 mm into them
roof = plate("roof", [(-56,0),(56,0),(0,34)], z=(-41,41), color="maroon", turn=(90,0,0))
move(roof, (0, -17, 54))
chimney = box("chimney", (18,28), (5,15), (60,95), "brown")
house = join("house", walls, roof, chimney)
cut(house, box("_door", (-9,9), (-37,-30), (0,30)))
for x in (-32, 32):
    cut(house, box("_window", (x-8,x+8), (-37,-30), (26,42)))
