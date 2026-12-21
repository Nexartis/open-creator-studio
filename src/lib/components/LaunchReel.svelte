<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	// Deterministic geometry keeps server and client renders identical.
	const skyline = [
		[0, 138, 68],
		[73, 195, 38],
		[116, 155, 74],
		[197, 110, 28],
		[232, 170, 36],
		[270, 211, 38],
		[313, 181, 29],
		[347, 203, 30],
		[382, 232, 28],
		[412, 219, 16],
		[434, 243, 24],
		[462, 239, 14],
		[478, 252, 49],
		[532, 231, 25],
		[559, 215, 15],
		[580, 223, 32],
		[616, 163, 23],
		[641, 147, 31],
		[677, 190, 23],
		[705, 166, 34],
		[742, 211, 38],
		[786, 112, 44],
		[836, 96, 55],
		[892, 165, 30]
	];
</script>

<svg aria-hidden="true" viewBox="0 0 920 500" preserveAspectRatio="xMidYMid slice" fill="none">
	<defs>
		<linearGradient id="ocs-sky" x2="0" y2="1">
			<stop stop-color="#080926" />
			<stop offset=".42" stop-color="#302065" />
			<stop offset=".73" stop-color="#a0448d" />
			<stop offset="1" stop-color="#ffa686" />
		</linearGradient>
		<radialGradient id="ocs-corona">
			<stop stop-color="#ff9b6f" />
			<stop offset=".54" stop-color="#fa5362" stop-opacity=".56" />
			<stop offset="1" stop-color="#ff4877" stop-opacity="0" />
		</radialGradient>
		<linearGradient id="ocs-sun" x2="0" y2="1">
			<stop stop-color="#fff9bd" />
			<stop offset=".36" stop-color="#ffbf68" />
			<stop offset="1" stop-color="#ff386a" />
		</linearGradient>
		<linearGradient id="ocs-street" x2="0" y2="1">
			<stop stop-color="#cf677e" />
			<stop offset=".14" stop-color="#4a316c" />
			<stop offset=".6" stop-color="#191637" />
			<stop offset="1" stop-color="#120f26" />
		</linearGradient>
		<linearGradient id="ocs-metal">
			<stop stop-color="#ed5174" />
			<stop offset=".18" stop-color="#562955" />
			<stop offset=".53" stop-color="#24172e" />
			<stop offset=".84" stop-color="#134e6e" />
			<stop offset="1" stop-color="#a1f3ff" />
		</linearGradient>
		<pattern id="ocs-windows" width="24" height="32" patternUnits="userSpaceOnUse">
			<path d="M0 4h3m8 0h6M4 24h12m4 0h3" stroke="#ff918e" stroke-width="1.5" />
			<path d="M12 11h11M4 17h3m9 0h4M0 29h7" stroke="#6da6de" stroke-width="1.5" />
		</pattern>
		<clipPath id="ocs-sun-stripes">
			<path
				d="M340 20h295v134H340zM340 157h295v18H340zM340 179h295v15H340zM340 199h295v12H340zM340 218h295v9H340zM340 235h295v6H340zM340 250h295v5H340z"
			/>
		</clipPath>
		<path id="ocs-ribbon" d="M414 360l76-1 55 2 57-1 34-6-19 17-202 1z" />
	</defs>

	<path d="M0 0h920v295H0z" fill="url(#ocs-sky)" />
	<circle cx="488" cy="185" r="280" fill="url(#ocs-corona)" />
	<g class="stars" fill="#d4ddff">
		{#each Array(65) as _, i}
			<circle
				cx={(i * 197) % 920}
				cy={(i * i * 47) % 177}
				r={i % 5 === 0 ? 1.3 : 0.7}
				opacity={0.4 + (i % 4) * 0.17}
			/>
		{/each}
	</g>
	<g class="sun">
		<circle cx="488" cy="165" r="111" fill="url(#ocs-sun)" clip-path="url(#ocs-sun-stripes)" />
	</g>
	<g class="clouds" fill="#ffa68d" opacity=".48">
		<path d="M311 132l54-3 12-4 30 5 66 2zm208 26 99-6 16-7 54-1 29 7 99 4zM241 194l62-1 32-7 28 5 53 2z" />
		<path d="M639 102l56-3 21-6 53 5 105 4zM306 86l84-2-43-4-37 1z" opacity=".42" />
	</g>
	<path
		d="M0 208l121-70 91 44 38-4 83 46 45-12 70 32 24-2 35 12 75-53 21 7 37-22 48 14 66-41 77 42 89-49v134H0z"
		fill="#713774"
	/>
	<path
		d="M0 152l147 54 44-8 57 19 36-3 57 23 62-4 77 36 80-25 91-39 66-2 149-61 54 66v74H0z"
		fill="#472963"
	/>
	<g class="skyline">
		{#each skyline as [x, y, width], i}
			<g transform="translate({x} {y})">
				<rect {width} height={285 - y} fill={i % 3 === 0 ? '#15152e' : '#231d46'} />
				<rect
					x="2"
					y="5"
					width={width - 4}
					height={277 - y}
					fill="url(#ocs-windows)"
					opacity={i % 2 === 0 ? 0.66 : 0.29}
				/>
				<path d="M0 0h{width}v{285 - y}" stroke={x > 500 ? '#a970a9' : '#fa8f8b'} stroke-width="1.3" />
				{#if i % 3 === 0}
					<path d="M5 0v-11h{width - 10}v11" fill="#1c1a38" />
					<path d="M8 -10v-28" stroke="#453264" stroke-width="2" />
					<circle cx="8" cy="-38" r="1.7" fill="#ff99ac" />
				{/if}
			</g>
		{/each}
		<path d="M720 271V110l12-14 7-47 5 47 15 12v163zM750 278V159h24v119zM631 282v-94h27v94" fill="#161739" />
		<path d="M724 205V112l10-13m7-42v154M636 192v79" stroke="#84faff" stroke-width="2" />
		<path d="M731 124h-9m29-9v64M768 164v48M294 210v59M358 210v30" stroke="#fa60ac" stroke-width="3" />
	</g>
	<path d="M0 269h920v231H0z" fill="url(#ocs-street)" />
	<path d="M0 259l482 11L0 372zm920 0-398 11 398 83z" fill="#121029" />
	<path d="M0 271l494 1L0 318zm920 0-413 1 413 36z" fill="#362451" />
	<path d="M0 246l483 23L0 266z" fill="#fa469a" />
	<path d="M920 229l-398 40 398-15z" fill="#118dc2" />
	<path d="M0 260l483 9L0 253z" fill="#ffa690" />
	<path d="M920 244l-398 25 398-18z" fill="#aef7fe" />
	<path d="M0 355l488-82L0 368z" fill="#ff647d" />
	<path d="M920 337l-403-64 403 78z" fill="#7af6ff" />
	<g class="road">
		<path d="M0 468l480-192L0 499zm920-23L525 276l395 194" fill="#9375b3" />
		<path
			d="M85 500l239-130-210 130zm275-151 41-22-39 22zm397 49-68-36 65 36zm163 72-92-40 92 55z"
			fill="#ffd6b4"
		/>
		<path d="M0 424l417-125L0 430zm32 76 309-154L53 500z" fill="#fd4181" opacity=".44" />
		<path d="M920 375L573 291l347 95zm0 34L577 299l343 116" fill="#65d6ff" opacity=".37" />
		<path d="M210 500l254-203-238 203zm562 0L554 303l198 197z" fill="#f19cd7" opacity=".33" />
	</g>
	<g class="car">
		<ellipse cx="513" cy="420" rx="202" ry="13" fill="#0d0919" />
		<path d="M392 388l63 9-51 103H251zm167-2 79-6 95 120h-80z" fill="#ff396e" opacity=".33" />
		<path d="M369 391l87-2-96 111h-15zm209-5 66 5 43 109h-13z" fill="#ff5674" opacity=".43" />
		<path d="M364 356h45v65h-45zm240 0h50v65h-50z" fill="#0a0817" />
		<path
			d="M360 379l-5-27 13-16 38-10 37-37 22-4 99 2 18 5 32 33 28 7 17 14-5 40-15 20-228 4-40-7z"
			fill="#100e21"
			stroke="url(#ocs-metal)"
			stroke-width="3"
		/>
		<path d="M440 290l22-4 102 1 16 5 37 36-26 1-21-32-119-1-29 37-31 2z" fill="url(#ocs-metal)" />
		<path d="M449 292h119l28 35-172 1z" fill="#13122a" />
		<path d="M448 294h122l6 8-137 1zm-11 12h141l5 5-150 1zm-6 9 154-1 5 5-164 1z" fill="#643066" />
		<path d="M440 290l17-4 104 1 18 5m-214 54 248-3 32-5" stroke="#ffc691" stroke-width="2" />
		<path d="M377 333l241-8 33 9-21 7-251 2-24 7z" fill="url(#ocs-metal)" />
		<path d="M363 356l14-3 95 3 3 16-103 2-9-7zm167-1 91-4 29-6-4 18-30 9-89-1z" fill="#fc2457" />
		<path d="M369 359l98 1 2 6-99 1zm166 1 82-3 25-6-1 6-23 6-85 2z" fill="#ffe0a5" />
		<path d="M392 351v25m25-25v25m25-25v25m120-25v25m25-25v25m25-25v25" stroke="#4a1028" stroke-width="4" />
		<path d="M360 378l256-3 39-10-17 17-24 6-242 3z" fill="url(#ocs-metal)" />
		<path d="M376 382l232-1 31-7" stroke="#dd5d85" stroke-width="2" />
		<path d="M490 358h23v6h-23z" fill="#dadbff" />
		<path d="M380 396h29m180-2h32" stroke="#ff944b" stroke-width="4" />
	</g>
</svg>

<style>
	svg {
		width: 100%;
		height: 100%;
		display: block;
	}
	@media (prefers-reduced-motion: no-preference) {
		:global(.ocs-intro) .car {
			animation: approach 2.1s cubic-bezier(0.18, 0.77, 0.28, 1) both;
			transform-origin: 510px 275px;
		}
		:global(.ocs-intro) .skyline {
			animation: approach 2s cubic-bezier(0.15, 0.7, 0.22, 1) both;
			transform-origin: 510px 275px;
		}
		:global(.ocs-intro) .road {
			animation: drive 0.56s linear 4;
			transform-origin: 510px 275px;
		}
		:global(.ocs-intro) .sun {
			animation: rise 2.2s cubic-bezier(0.16, 0.75, 0.26, 1) both;
		}
		:global(.ocs-intro) .clouds {
			animation: drift 2.2s ease-out both;
		}
		:global(.ocs-intro) .stars {
			animation: drift 2.2s ease-out reverse both;
		}
	}
	@keyframes rise {
		from {
			transform: translateY(98px);
		}
	}
	@keyframes approach {
		from {
			transform: scale(0.72);
		}
	}
	@keyframes drift {
		from {
			transform: translateX(-40px);
		}
	}
	@keyframes drive {
		from {
			transform: scale(0.65);
			opacity: 0.12;
		}
		70% {
			opacity: 1;
		}
		to {
			transform: scale(1.22);
			opacity: 0.68;
		}
	}
</style>
