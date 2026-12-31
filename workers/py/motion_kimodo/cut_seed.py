#!/usr/bin/env python3
"""
Cuts a seed out of a take by Kimodo, as soma-motion/1 with the hips as its root.

    cut_seed.py loop TAKE.bvh FIRST LAST ID OUT.soma.json   one stride, made a seamless loop on the spot
    cut_seed.py again TAKE.bvh FIRST LAST ID OUT.soma.json  one blow or one stroke of work, made a seamless loop where they stand
    cut_seed.py part TAKE.bvh FIRST LAST ID OUT.soma.json   a part, with the hips over the origin all the time
    cut_seed.py lie TAKE.bvh FIRST LAST ID OUT.soma.json    from standing to lying or back, and the hips go where they go

`studio motion retarget --emit-soma-seed` keeps the place of the outermost bone only. In Kimodo's takes that is one above the hips which never
moves, so a seed made with it has lost how the hips go down as somebody sits. This one keeps it. Frames are the take's own. Needs numpy and scipy.

A loop begins best where one foot passes the other under the body. What is left over at its seam is spread over the whole stride, and left and right
are made alike, each half a stride after the other. Work is done over and over too, but each hand has its own part in it, so `again` leaves left and
right as they are, and the head as well, since it looks at the work; for somebody who looks around --level brings it level. In a part the game moves the body, from where somebody stands to the seat for one, so only its height
is left in it, unless it is done with the feet in one place (--stands). Whoever gets into bed or up from the ground swings round while they do it, so `lie`
leaves the way and the turn in: they stand over the origin and face +Z at the end at which they stand, and the game puts that where it has to be. Kimodo's people hold their heads higher than ours: a loop's head is brought level on the whole, and a part's is lowered by --nod degrees.
"""
import argparse
import json
import os
import re

import numpy as np
from scipy.spatial.transform import Rotation, Slerp

FINGERS = re.compile(r"(thumb|index|middle|ring|pinky)", re.I)
KEPT_FINGERS = re.compile(r"(index1|middle1|pinky1|thumbend|middleend)$", re.I)
ON_THE_HEAD = ("Head", "HeadEnd", "Jaw", "LeftEye", "RightEye")
# How far the head still looks up after it was brought level, in degrees, as a face does that looks ahead.
LEVEL = 3


class Take:
    """A BVH as it is in the world: `places` is frames x joints x 3 in metres, `turns` frames x joints x 4."""

    def __init__(self, path):
        self.name = os.path.basename(path)
        self.names, self.parents, offsets, channels, stack = [], [], [], [], []
        lines = open(path).read().split("\n")
        at = 0
        while not lines[at].strip().startswith("MOTION"):
            words = lines[at].split()
            if words and words[0] in ("ROOT", "JOINT", "End"):
                self.names.append(words[1] if words[0] != "End" else self.names[stack[-1]] + "End")
                self.parents.append(stack[-1] if stack else -1)
                offsets.append([0, 0, 0])
                channels.append([])
            elif words and words[0] == "{":
                stack.append(len(self.names) - 1)
            elif words and words[0] == "}":
                stack.pop()
            elif words and words[0] == "OFFSET":
                offsets[stack[-1]] = [float(word) for word in words[1:4]]
            elif words and words[0] == "CHANNELS":
                channels[stack[-1]] = words[2:]
            at += 1
        count = int(lines[at + 1].split()[1])
        self.fps = round(1 / float(lines[at + 2].split()[2]))
        data = np.array([[float(word) for word in line.split()] for line in lines[at + 3 : at + 3 + count]])
        offsets = np.array(offsets, float)
        scale = 0.01 if np.abs(offsets).max() > 3 else 1
        offsets *= scale
        joints = len(self.names)
        turns, self.places, self.rest, column = [None] * joints, np.zeros((count, joints, 3)), np.zeros((joints, 3)), 0
        for joint in range(joints):
            move, axes, angles = np.tile(offsets[joint], (count, 1)), "", []
            for channel in channels[joint]:
                if channel.endswith("position"):
                    move[:, "XYZ".index(channel[0])] = data[:, column] * scale
                else:
                    axes += channel[0]
                    angles.append(data[:, column])
                column += 1
            turn = Rotation.from_euler(axes, np.array(angles).T, degrees=True) if axes else Rotation.identity(count)
            parent = self.parents[joint]
            self.rest[joint] = offsets[joint] + (self.rest[parent] if parent >= 0 else 0)
            turns[joint] = turn if parent < 0 else turns[parent] * turn
            self.places[:, joint] = move if parent < 0 else self.places[:, parent] + turns[parent].apply(move)
        self.turns = np.stack([turn.as_quat() for turn in turns], 1)

    def seed(self, name, about, hips, turns):
        for frame in range(1, len(turns)):
            over = (turns[frame] * turns[frame - 1]).sum(1) < 0
            turns[frame, over] *= -1
        keep = [i for i, joint in enumerate(self.names) if joint != "Root" and (not FINGERS.search(joint) or KEPT_FINGERS.search(joint))]
        where = {joint: i for i, joint in enumerate(keep)}

        def above(joint):
            joint = self.parents[joint]
            while joint >= 0 and joint not in where:
                joint = self.parents[joint]
            return joint

        numbers = lambda values, digits: [round(float(value), digits) for value in values]
        return {
            "schema": "soma-motion/1", "skeleton": "soma-77", "name": name, "fps": self.fps, "upAxis": "+Y", "unit": "m", "about": about,
            "jointNames": [self.names[joint] for joint in keep],
            "parentIndices": [where.get(above(joint), -1) for joint in keep],
            "restOffsets": [numbers(self.rest[joint] - self.rest[above(joint)], 5) if above(joint) >= 0 else [0, 0, 0] for joint in keep],
            "frames": [{"rootPos": numbers(hips[i], 5), "globalQuats": [numbers(turns[i, joint], 6) for joint in keep]} for i in range(len(hips))],
        }


def turned(by, turns):
    return (by * Rotation.from_quat(turns.reshape(-1, 4))).as_quat().reshape(turns.shape)


def about_up(way):
    """The turn that brings a way on the ground to +Z."""
    return Rotation.from_euler("y", -np.degrees(np.arctan2(way[0], way[2])), degrees=True)


def nod(take, turns, by):
    """Lowers the head by so many degrees about its own ears. The neck takes half of it."""
    for name, much in [("Neck2", 0.5)] + [(name, 1) for name in ON_THE_HEAD]:
        joint = take.names.index(name)
        ears = Rotation.from_quat(turns[:, joint]).apply([1, 0, 0])
        turns[:, joint] = turned(Rotation.from_rotvec(np.radians(by * much) * ears), turns[:, joint])


def level(take, turns):
    looks = Rotation.from_quat(turns[:, take.names.index("Head")]).apply([0, 0, 1])[:, 1]
    nod(take, turns, np.degrees(np.arcsin(looks)).mean() - LEVEL)


def hold_out(take, turns, by):
    """Holds both arms so many degrees further from the body, for people who are broader than Kimodo's."""
    ahead = Rotation.from_quat(turns[:, take.names.index("Chest")]).apply([0, 0, 1])
    for side, way in (("Left", 1), ("Right", -1)):
        top = take.names.index(side + "Arm")
        for joint in range(len(take.names)):
            above = joint
            while above >= 0 and above != top:
                above = take.parents[above]
            if above == top:
                turns[:, joint] = turned(Rotation.from_rotvec(np.radians(by * way) * ahead), turns[:, joint])


def lean(take, turns, by):
    """Leans the back so many degrees further forward over the hips. The head and the arms stay turned as they are, so the arms still hang and the eyes look ahead."""
    back = [("Spine1", 0.5), ("Spine2", 0.8), ("Chest", 1), ("LeftShoulder", 1), ("RightShoulder", 1), ("Neck1", 0.6), ("Neck2", 0.3)]
    aside = Rotation.from_quat(turns[:, take.names.index("Hips")]).apply([1, 0, 0]).mean(0)
    for name, much in back:
        joint = take.names.index(name)
        turns[:, joint] = turned(Rotation.from_rotvec(np.radians(by * much) * aside), turns[:, joint])


def leans(take, turns):
    """How far the back leans forward on the whole, in degrees, from the hips to the neck."""
    over, joint = np.zeros((len(turns), 3)), take.names.index("Neck1")
    while take.names[joint] != "Hips":
        above = take.parents[joint]
        over += Rotation.from_quat(turns[:, above]).apply(take.rest[joint] - take.rest[above])
        joint = above
    return float(np.degrees(np.arctan2(over[:, 2], over[:, 1])).mean())


def loop(take, first, last):
    hips, many = take.places[:, take.names.index("Hips")], last - first
    way = hips[last] - hips[first]
    far, face, along = float(np.hypot(way[0], way[2])), about_up(way), np.linspace(0, 1, many + 1)
    # What they went is taken out evenly, so that the ground goes back under them at one pace.
    root = face.apply(hips[first : last + 1] - hips[first])
    root -= along[:, None] * (root[-1] - root[0])
    root[:, 1] += hips[first, 1]
    turns = turned(face, take.turns[first : last + 1])
    for joint in range(len(take.names)):
        over = (Rotation.from_quat(turns[0, joint]) * Rotation.from_quat(turns[many, joint]).inv()).as_rotvec()
        turns[:, joint] = (Rotation.from_rotvec(over[None] * along[:, None]) * Rotation.from_quat(turns[:, joint])).as_quat()
    # Left and right alike: the mean of the stride and of its mirror image half a stride later.
    other = [take.names.index(name.replace("Left", "?").replace("Right", "Left").replace("?", "Right")) for name in take.names]
    frames = np.arange(many + 1)
    later = (np.arange(many) + many / 2) % many
    even = np.zeros((many, len(take.names), 4))
    for joint in range(len(take.names)):
        mirror = Slerp(frames, Rotation.from_quat(turns[:, other[joint]]))(later).as_quat() * [1, -1, -1, 1]
        its = turns[:many, joint]
        mirror[(mirror * its).sum(1) < 0] *= -1
        mean = its + mirror
        even[:, joint] = mean / np.linalg.norm(mean, axis=1)[:, None]
    mirror = np.stack([np.interp(later, frames, root[:, axis]) for axis in range(3)], 1)
    mirror[:, 0] = 2 * root[:many, 0].mean() - mirror[:, 0]
    root = (root[:many] + mirror) / 2
    root[:, [0, 2]] -= root[:, [0, 2]].mean(0)
    level(take, even)
    return np.concatenate([root, root[:1]]), np.concatenate([even, even[:1]]), f"One stride of {far:.2f} m on the spot, left and right made alike and the head level"


def again(take, first, last):
    hips, many = take.names.index("Hips"), last - first
    face, along = about_up(Rotation.from_quat(take.turns[first:last, hips]).apply([0, 0, 1]).mean(0)), np.linspace(0, 1, many + 1)
    root = face.apply(take.places[first : last + 1, hips])
    root -= along[:, None] * (root[-1] - root[0])
    root[:, [0, 2]] -= root[:many, [0, 2]].mean(0)
    turns = turned(face, take.turns[first : last + 1])
    for joint in range(len(take.names)):
        over = (Rotation.from_quat(turns[0, joint]) * Rotation.from_quat(turns[many, joint]).inv()).as_rotvec()
        turns[:, joint] = (Rotation.from_rotvec(over[None] * along[:, None]) * Rotation.from_quat(turns[:, joint])).as_quat()
    return root, turns, "Once over, made a loop where they stand"


def part(take, first, last, lower, stands):
    hips = take.names.index("Hips")
    face = about_up(Rotation.from_quat(take.turns[[first, last], hips]).apply([0, 0, 1]).mean(0))
    root = np.zeros((last - first + 1, 3))
    root[:, 1] = take.places[first : last + 1, hips, 1]
    if stands:
        root[:, [0, 2]] = face.apply(take.places[first : last + 1, hips] - take.places[first, hips])[:, [0, 2]]
    turns = turned(face, take.turns[first : last + 1])
    nod(take, turns, lower)
    return root, turns, f"The {'feet stay where they are' if stands else 'hips stay over the origin'}, and the head is {lower:g} degrees lower"


def lie(take, first, last, lower, swing, mirrored):
    hips = take.names.index("Hips")
    places, turns = take.places[first : last + 1, hips].copy(), take.turns[first : last + 1].copy()
    stands = 0 if places[0, 1] > places[-1, 1] else -1
    face = about_up(Rotation.from_quat(turns[stands, hips]).apply([0, 0, 1]))
    root, turns = face.apply(places - places[stands] * [1, 0, 1]), turned(face, turns)
    how = "They stand over the origin, and lie where that leads"
    if swing:
        # While both feet are off the floor nobody sees whether they swing round a little further. The end at which they stand stays as it is.
        begins, ends, by = swing
        part = np.clip((np.arange(first, last + 1) - begins) / (ends - begins), 0, 1)
        part = part * part * (3 - 2 * part)
        for frame, much in enumerate(part if stands == 0 else 1 - part):
            turns[frame] = turned(Rotation.from_euler("y", by * much, degrees=True), turns[frame])
        how += f", {by:g} degrees further round between the frames {begins:g} and {ends:g}"
    if mirrored:
        other = [take.names.index(name.replace("Left", "?").replace("Right", "Left").replace("?", "Right")) for name in take.names]
        turns, root = turns[:, other] * [1, -1, -1, 1], root * [-1, 1, 1]
        how += ", left and right exchanged"
    nod(take, turns, lower)
    return root, turns, how


if __name__ == "__main__":
    asks = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    asks.add_argument("makes", choices=["loop", "again", "part", "lie"])
    asks.add_argument("take")
    asks.add_argument("first", type=int)
    asks.add_argument("last", type=int)
    asks.add_argument("id")
    asks.add_argument("out")
    asks.add_argument("--nod", type=float, default=11, help="for a part or one who lies: how many degrees lower the head is held (default 11)")
    asks.add_argument("--swing", type=float, nargs=3, metavar=("BEGINS", "ENDS", "DEGREES"), help="for one who lies: how many degrees further round they are swung, and between which frames")
    asks.add_argument("--mirror", action="store_true", help="for one who lies: left and right are exchanged, for the other side of the bed")
    asks.add_argument("--stands", action="store_true", help="for a part: the feet stay and the hips go back and ahead over them, as when somebody lifts something")
    asks.add_argument("--level", action="store_true", help="for work: the head is brought level on the whole, as a loop's always is")
    asks.add_argument("--arms", type=float, default=0, help="how many degrees further from the body the arms are held, for broader people")
    asks.add_argument("--lean", type=float, help="for a loop: how many degrees the back leans forward on the whole, if not as in the take")
    asked = asks.parse_args()
    take = Take(asked.take)
    if asked.makes == "part":
        hips, turns, how = part(take, asked.first, asked.last, asked.nod, asked.stands)
    elif asked.makes == "lie":
        hips, turns, how = lie(take, asked.first, asked.last, asked.nod, asked.swing, asked.mirror)
    else:
        hips, turns, how = (loop if asked.makes == "loop" else again)(take, asked.first, asked.last)
    if asked.lean is not None:
        lean(take, turns, (asked.lean - leans(take, turns)) / 0.85)
        how += f", leaning {asked.lean:g} degrees forward"
    if asked.level:
        level(take, turns)
        how += ", the head level"
    hold_out(take, turns, asked.arms)
    how += f", the arms {asked.arms:g} degrees further out" if asked.arms else ""
    with open(asked.out, "w") as file:
        json.dump(take.seed(asked.id, f"{how}. Frames {asked.first} to {asked.last} of {take.name}, made with Kimodo-SOMA-RP-v1.2.", hips, turns), file, separators=(",", ":"))
    print(f"{asked.out}: {(asked.last - asked.first) / take.fps:.2f} s, hips {hips[:, 1].min():.2f} to {hips[:, 1].max():.2f} m, leaning {leans(take, turns):.1f} degrees forward")
