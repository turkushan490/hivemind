# living radio (a cartoon thing with a face, arms and legs), 100 mm high: build the thing on z = 0, mascot() does the rest
case = box("case", (-40,40), (-15,15), (0,52), "teal", radius=6)
speaker = disc("speaker", (0,-14,26), 21, 4, "navy", dome=2)
knob = disc("knob", (31,-14,40), 4, 5, "gold")
handle = limb("handle", [(-24,0,50),(-22,0,64),(22,0,64),(24,0,50)], [2.5,2.5,2.5,2.5], "silver")
radio = mascot("radio", [case, speaker, knob, mirror(knob), handle], face_on=speaker, color="navy", glove="white", shoe="orange", feet=0.4, pose="wave")
