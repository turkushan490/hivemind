# mechanical part: a flanged bearing housing, 80 mm across, with a bore, 4 bolt holes and ribs
flange = cylinder("flange", (0,0,0), (0,0,8), 40, color="silver")
boss = cylinder("boss", (0,0,0), (0,0,30), 20, color="silver")
ribs = ring_of(box("rib", (18,36), (-2.5,2.5), (6,20), "silver"), 4)
housing = join("housing", flange, boss, ribs)
cut(housing, cylinder("_bore", (0,0,-1), (0,0,31), 11))
bolt = cylinder("_bolt", (22,22,-1), (22,22,9), 3.2)  # 4 holes on a 62 mm circle: the first at 31 mm from the middle, between the ribs
cut(housing, ring_of(bolt, 4))
round_edges(housing, 1)
