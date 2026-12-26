# small car, 120 mm long, the front at -y; a boxy loft (round=5) for the body, a narrower one for the cabin
body = loft("body", [(-60,50,14,0,15),(-56,52,20,0,16),(-30,54,22,0,17),(35,54,22,0,17),(58,52,20,0,17),(61,48,12,0,17)], "red", axis="y", round=5)
cabin = loft("cabin", [(-22,46,4,0,28),(-12,46,18,0,34),(22,46,18,0,34),(32,46,4,0,28)], "red", axis="y", round=6)
glass = loft("glass", [(-20,47,3,0,30),(-11,47,14,0,35),(21,47,14,0,35),(30,47,3,0,30)], "#9fd4ff", axis="y", round=6)
car = join("car", body, cabin)
wheels = [cylinder("wheel", (x - 4 if x < 0 else x + 4, y, 10), (x + 4 if x < 0 else x - 4, y, 10), 10, color="black") for x in (-25, 25) for y in (-36, 36)]
hubs = [cylinder("hub", (x * 1.18, y, 10), (x * 1.21, y, 10), 5, color="silver") for x in (-25, 25) for y in (-36, 36)]
lights = [ball("light", (x, -60, 22), (9, 3, 5), "yellow") for x in (-17, 17)]
rear = [ball("rear_light", (x, 61, 22), (9, 3, 4), "red") for x in (-17, 17)]
bumper = box("bumper", (-26, 26), (-63, -58), (8, 13), "grey", radius=2)
