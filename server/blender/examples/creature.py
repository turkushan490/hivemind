# standing horned monster on two legs from one creature() line, with a spike on each shoulder added, 140 mm high
# plan (shares of the height, read from the picture): head 0.26, belly 0.46 wide, legs 0.24, tail 0.6, horn 0.14
body = creature("monster", height=140, color="green", belly_color="cream", head=0.26, snout=0.13, snout_width=0.7, shoulders=0.42, belly=0.46, legs=0.24, leg_thick=0.2, arms=0.36, arm_thick=0.13, pose="ready", tail=0.6, tail_thick=0.18, tail_up=0.3, horn=0.14, ears=0.1, spikes=8, spike_size=0.08, belly_plates=5, claws=3, toes=3, angry=True)
top = on(body.shoulder, (0.7,0,1))
pad = cone("pad", top - (2,0,3), top + (8,0,12), 6, 0, "cream")
monster = blend("creature", body, pad, mirror(pad))
