import { MathUtils, Vector3, type PerspectiveCamera } from "three";

// Same spherical coordinates, input gains and time step as amo_office_3d_scalable.html.
export class OfficeOrbit {
  readonly target = new Vector3(.4,.7,.2);
  readonly desiredTarget = this.target.clone();
  theta = Math.PI*.23;
  desiredTheta = this.theta;
  phi = Math.PI*.30;
  desiredPhi = this.phi;
  radius = 22;
  desiredRadius = this.radius;
  private readonly right = new Vector3();
  private readonly forward = new Vector3();

  rotate(dx:number,dy:number) {
    this.desiredTheta -= dx*.007;
    this.desiredPhi = MathUtils.clamp(this.desiredPhi-dy*.006,.24,Math.PI*.46);
  }

  pan(dx:number,dy:number) {
    const s = this.radius*.0014;
    const sin = Math.sin(this.theta), cos = Math.cos(this.theta);
    this.desiredTarget.addScaledVector(this.right.set(cos,0,-sin),-dx*s);
    this.desiredTarget.addScaledVector(this.forward.set(-sin,0,-cos),dy*s);
  }

  zoom(factor:number,following=false) {
    this.desiredRadius = MathUtils.clamp(this.desiredRadius*factor,following?2.4:7.5,38);
  }

  sync(camera:PerspectiveCamera,dt:number,immediate=false) {
    const k = immediate ? 1 : Math.min(.05,dt)*7.5;
    this.target.lerp(this.desiredTarget,k);
    this.theta += (this.desiredTheta-this.theta)*k;
    this.phi += (this.desiredPhi-this.phi)*k;
    this.radius += (this.desiredRadius-this.radius)*k;
    const horizontal = this.radius*Math.sin(this.phi);
    camera.position.set(
      this.target.x+horizontal*Math.sin(this.theta),
      this.target.y+this.radius*Math.cos(this.phi),
      this.target.z+horizontal*Math.cos(this.theta),
    );
    camera.lookAt(this.target);
  }
}
